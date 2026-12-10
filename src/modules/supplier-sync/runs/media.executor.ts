import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { readApplied } from '../apply/apply.types';
import { ConnectorRegistry } from '../connectors/connector-registry';
import { SupplierError } from '../connectors/supplier-errors';
import {
  MEDIA_CURSOR_EVERY_FILES,
  MEDIA_ISSUE_LEVEL,
  MEDIA_PLAN_BATCH_MODELS,
  MEDIA_POISON_ATTEMPTS,
  MEDIA_SAMPLE_BYTES,
  MEDIA_SAMPLE_FILES,
  MEDIA_STAGES,
  MEDIA_WORK_BATCH_MODELS,
  type MediaIssueCode,
  type MediaModelAction,
  type MediaRole,
  type MediaStage,
} from '../media/media.constants';
import { MediaBudget, MediaStreaks } from '../media/media-budget';
import { fetchWithRetry, MediaFetchAbortedError } from '../media/media-http';
import { blobAddress, mediaKeyBase } from '../media/media-keys';
import {
  planModelMedia,
  type ImportFacts,
  type MediaPlanOutcome,
  type MediaShopState,
  type PlannerSource,
} from '../media/media-planner';
import { MediaShopReader } from '../media/media-shop-reader';
import { hostOnly, mediaFileName } from '../media/media-url';
import { wantedMedia, wantedUrls } from '../media/media-wanted';
import {
  emptyMediaRunStats,
  ImagePipeline,
  isMediaPilot,
  withinPilotBudget,
  MediaFetcher,
  MediaLedger,
  MediaShopWriter,
  MediaStore,
  readMediaApplied,
  readMediaLock,
  resolveMediaOptions,
  storedMediaQueued,
  type MediaCursor,
  type MediaModelRow,
  type MediaQueuedSettings,
  type MediaRunOptions,
  type MediaRunStats,
  type MediaSourceRow,
  type MediaVariantRow,
  type WantedModelMedia,
} from '../media/media.types';
import { MediaRunExecutor } from '../media/media-run-executor';
import { ApplyListingIndex, ApplyRevalidation } from './apply-effects';
import type { ApplyExecuteInput } from './apply.executor';
import { RunLostError, type ExecuteResult } from './dry-run.executor';
import {
  emptyGuardCounts,
  evaluateMediaGuards,
  mediaPreflight,
  type MediaGuardCounts,
  type MediaGuardResult,
} from './media-guards';
import { MediaPurge } from './media-purge';
import {
  buildMediaReport,
  emptyPreview,
  type MediaPreview,
  type MediaPurgeCounts,
} from './media-report';
import {
  MediaRunStore,
  type MediaIssue,
  type MediaModelFilter,
  type MediaOutcome,
} from './media-run.store';
import { restoreRunStats, type RunStats } from './run-state';

/** Test hooks of the media executor (no real waiting, crash simulation). */
export interface MediaTuning {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called after a model transaction. */
  afterModel?: (modelCode: string) => void | Promise<void>;
  /** Called after a file is stored (before the model is written). */
  afterFile?: (sourceId: string) => void | Promise<void>;
  /** Called after a work batch is committed. */
  afterBatch?: (batchIndex: number) => void | Promise<void>;
}
export const SUPPLIER_MEDIA_TUNING = Symbol('SUPPLIER_MEDIA_TUNING');

/** Pause after a lock timeout before the single retry of a model (10.5). */
const WRITE_RETRY_WAIT_MS = 2_000;
/** Models in a row that could not be written stop the run (phase 2 rule). */
const MAX_WRITE_FAILURE_STREAK = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Duration samples kept for the report's percentiles. */
const TIME_SAMPLES_MAX = 2_000;

/** Why the run stopped without finishing. */
class MediaStop extends Error {
  constructor(
    readonly kind: 'shutdown' | 'cancelled' | 'failed',
    readonly error: string | null = null,
  ) {
    super(kind);
    this.name = 'MediaStop';
  }
}

interface Session {
  input: ApplyExecuteInput;
  options: MediaRunOptions;
  queued: MediaQueuedSettings;
  dry: boolean;
  pilot: boolean;
  stats: RunStats;
  m: MediaRunStats;
  pending: MediaIssue[];
  /** Issue codes raised once per run (by key). */
  once: Set<string>;
  hosts: string[];
  apiHosts: string[];
  suffixes: string[];
  creatorId: string;
  filter: MediaModelFilter;
  removalsAllowed: boolean;
  /** Plan covered every imported model (no allowlist, no origin). */
  whole: boolean;
  budget: MediaBudget | null;
  streaks: MediaStreaks;
  /** Set when a budget ended the fetching: the rest of the run only writes. */
  fetchStop: string | null;
  lastFetchAt: number | null;
  filesSinceCommit: number;
  writeFailures: number;
  guard: MediaGuardCounts;
  guards: MediaGuardResult[];
  preview: MediaPreview;
  purge: MediaPurgeCounts | null;
  unreferenced: { marked: number; cleared: number } | null;
  publicChanged: boolean;
  stageMs: Record<string, number>;
  times: { download: number[]; encode: number[] };
  cursor: MediaCursor;
}

interface BatchData {
  models: MediaModelRow[];
  wanted: Map<string, WantedModelMedia>;
  sources: Map<string, MediaSourceRow>;
  addresses: Map<string, string>;
  shop: Map<string, MediaShopState>;
}

const realSleep = (ms: number): Promise<void> =>
  ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();

const codeOf = (error: string | null): string | null =>
  error ? error.split(':')[0] : null;

function restoreCursor(raw: unknown): MediaCursor {
  const o =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const num = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  const stage =
    typeof o.stage === 'string' &&
    (MEDIA_STAGES as readonly string[]).includes(o.stage)
      ? (o.stage as MediaStage)
      : 'plan';
  return {
    stage,
    batch_i: num(o.batch_i),
    total: num(o.total),
    files_done: num(o.files_done),
    bytes_done: num(o.bytes_done),
  };
}

function importFacts(applied: unknown): ImportFacts | null {
  const product = readApplied(applied)?.product ?? null;
  if (!product) return null;
  return {
    image_mode: product.image_mode,
    color_option: product.option_names.color,
    color_values: product.option_values.color,
  };
}

/**
 * Executes one MEDIA run (plans/namez-business/PHASE5-DESIGN.md, section
 * 10): no supplier API call, no login. It reads the ledger and, in copy
 * mode, downloads from the media host without any credential.
 *
 *   plan      wanted sets, source rows, guard counts (no shop write, no
 *             download); a dry run ends here with its preview
 *   models    batches of 10 models: fetch (copy), then one transaction per
 *             model whose sources are all final
 *   finalize  unreferenced marks, purge on request, one revalidation
 *   report
 *
 * Executes from `options.queued` of the run row, never from the live
 * connection settings (R3). Provided only by the runner module.
 */
@Injectable()
export class MediaExecutor extends MediaRunExecutor {
  private readonly logger = new Logger(MediaExecutor.name);
  private readonly tuning: MediaTuning;

  constructor(
    private readonly store: MediaRunStore,
    private readonly connectors: ConnectorRegistry,
    private readonly fetcher: MediaFetcher,
    private readonly pipeline: ImagePipeline,
    private readonly media: MediaStore,
    private readonly ledger: MediaLedger,
    private readonly writer: MediaShopWriter,
    private readonly shopReader: MediaShopReader,
    private readonly purger: MediaPurge,
    private readonly listing: ApplyListingIndex,
    private readonly revalidation: ApplyRevalidation,
    @Optional() @Inject(SUPPLIER_MEDIA_TUNING) tuning?: MediaTuning,
  ) {
    super();
    this.tuning = tuning ?? {};
  }

  private now(): number {
    return this.tuning.now ? this.tuning.now() : Date.now();
  }

  private sleep(ms: number): Promise<void> {
    return (this.tuning.sleep ?? realSleep)(ms);
  }

  async execute(input: ApplyExecuteInput): Promise<ExecuteResult> {
    const { run, connection } = input;
    const stats = restoreRunStats(run.stats);
    const fresh = !stats.media;
    const m = stats.media ?? emptyMediaRunStats();
    stats.media = m;
    const failed = (error: string): ExecuteResult => ({
      status: 'FAILED',
      error,
      stats,
      report: null,
      reportBytes: null,
    });

    const options = resolveMediaOptions(run.options);
    const queued = storedMediaQueued(run.options);
    if (!queued) {
      return failed(
        'SUPPLIER_RUN_OPTIONS_INVALID: the run does not record the settings it was queued with',
      );
    }
    const connector = this.connectors.find(connection.connector_key);
    if (!connector) {
      return failed(
        'SUPPLIER_CONNECTOR_UNKNOWN: the connector of this connection is not registered',
      );
    }
    const caps = connector.capabilities();
    const dry = run.mode === 'DRY_RUN';
    const apiHosts = Object.values(caps.hostByEnvironment ?? {}).map(hostOnly);
    const snapshotHosts = new Set(
      queued.media_hosts.map((h) => h.trim().toLowerCase()),
    );
    // The strictest list: what the connector names now AND what the run was
    // queued with, never an API host.
    const hosts = (caps.mediaHosts ?? [])
      .map((h) => h.trim().toLowerCase())
      .filter((h) => snapshotHosts.has(h) && !apiHosts.includes(h));

    let storeFacts: { creator_id: string; live: boolean } | null;
    let appOn: boolean;
    let read: Awaited<ReturnType<MediaRunStore['readFacts']>> = null;
    let dryRunStatus: string | null = null;
    let pilotOutside: number | null = null;
    try {
      storeFacts = await this.store.readStore(connection.store_id);
      if (
        isMediaPilot(options) &&
        queued.mode !== 'off' &&
        storeFacts &&
        !storeFacts.live
      ) {
        pilotOutside = await this.store.mediaModelsOutside(
          connection.id,
          options.model_codes ?? [],
        );
      }
      appOn = (await input.storeGate()) === 'ok';
      if (queued.mode !== 'off') {
        read = await this.store.readFacts(connection.id, queued.ledger_run_id);
      }
      if (!dry && queued.dry_run_id) {
        dryRunStatus =
          (await this.store.latestMediaDryRun(connection.id, queued.dry_run_id))
            ?.status ?? null;
      }
    } catch (e) {
      if (e instanceof RunLostError) throw e;
      return failed(`INTERNAL_ERROR: ${e instanceof Error ? e.name : 'Error'}`);
    }
    const driver =
      'driver' in this.media
        ? ((this.media as unknown as { driver: 'local' | 's3' }).driver ?? null)
        : null;
    const refusal = mediaPreflight({
      dry,
      options,
      queued,
      write_environments: caps.writeEnvironments,
      hosts_source: caps.mediaHostsSource,
      hosts,
      store: storeFacts,
      app_on: appOn,
      storage_driver: driver,
      read,
      dry_run_status: dryRunStatus,
      pilot_models_outside: pilotOutside,
    });
    if (refusal) return failed(refusal);
    const store = storeFacts!;

    const s: Session = {
      input,
      options,
      queued,
      dry,
      pilot: withinPilotBudget(options, pilotOutside) && !store.live,
      stats,
      m,
      pending: [],
      once: new Set(),
      hosts,
      apiHosts,
      suffixes: [...(caps.mediaHostSuffixes ?? [])],
      creatorId: store.creator_id,
      filter: {
        connection_id: connection.id,
        store_id: connection.store_id,
        ledger_run_id: queued.mode === 'off' ? null : queued.ledger_run_id,
        model_codes: options.model_codes,
        origin: options.origin,
      },
      // A removal is never planned from a read that did not finish its
      // MISSING sweep (10.4); mode off removes on purpose.
      removalsAllowed: queued.mode === 'off' || read?.sweep === 'done',
      whole: options.model_codes === null && options.origin === null,
      budget: null,
      streaks: new MediaStreaks(),
      fetchStop: null,
      lastFetchAt: null,
      filesSinceCommit: 0,
      writeFailures: 0,
      guard: emptyGuardCounts(),
      guards: [],
      preview: emptyPreview(),
      purge: null,
      unreferenced: null,
      publicChanged: false,
      stageMs: {},
      times: { download: [], encode: [] },
      cursor: fresh
        ? { stage: 'plan', batch_i: 0, total: 0, files_done: 0, bytes_done: 0 }
        : restoreCursor(run.cursor),
    };

    let status: ExecuteResult['status'] = 'SUCCEEDED';
    let error: string | null = null;
    try {
      if (fresh)
        await this.commit(s, s.cursor, { stage: 'plan', done: 0, total: 0 });
      await this.runStages(s);
    } catch (e) {
      if (e instanceof RunLostError) throw e;
      const stop = this.asStop(s, e);
      if (stop?.kind === 'shutdown') {
        await this.saveQuietly(s);
        throw new SupplierError('SUPPLIER_CANCELLED', 'the run was stopped', {
          shutdown: true,
        });
      }
      if (stop?.kind === 'cancelled') status = 'CANCELLED';
      else {
        status = 'FAILED';
        error = stop
          ? stop.error
          : `INTERNAL_ERROR: ${e instanceof Error ? e.name : 'Error'}`;
      }
      await this.saveQuietly(s);
    }

    // The run is over: one flush when it wrote something public, also when
    // it was cancelled or failed after such a write.
    await this.revalidate(s);
    let report: Record<string, unknown> | null = null;
    let reportBytes: number | null = null;
    try {
      const built = await this.buildReport(s, codeOf(error));
      report = built.report;
      reportBytes = built.bytes;
    } catch (e) {
      if (status === 'SUCCEEDED') {
        status = 'FAILED';
        error = `INTERNAL_ERROR: ${e instanceof Error ? e.name : 'Error'}`;
      }
    }
    return { status, error, stats: s.stats, report, reportBytes };
  }

  /** A thrown value as a stop of the run, or null for an unexpected error. */
  private asStop(s: Session, e: unknown): MediaStop | null {
    if (e instanceof MediaStop) return e;
    if (e instanceof MediaFetchAbortedError || s.input.signal.aborted) {
      return new MediaStop(
        s.input.signal.reason === 'shutdown' ? 'shutdown' : 'cancelled',
      );
    }
    if (e instanceof Error && e.name === 'ApplyRunLostError')
      throw new RunLostError();
    return null;
  }

  // -- Stages ----------------------------------------------------------------------

  private async runStages(s: Session): Promise<void> {
    if (s.cursor.stage === 'plan') {
      await this.timed(s, 'plan', () => this.stagePlan(s));
      if (s.dry) {
        s.cursor = { ...s.cursor, stage: 'report' };
        await this.commit(s, s.cursor, {
          stage: 'report',
          done: s.preview.models,
          total: s.preview.models,
        });
        return;
      }
      const total = await this.store.countModels(s.filter);
      s.cursor = { ...s.cursor, stage: 'models', batch_i: 0, total };
      s.m.remaining = 0;
      await this.commit(s, s.cursor, { stage: 'models', done: 0, total });
    }
    if (s.dry) return;
    if (s.cursor.stage === 'models') {
      await this.timed(s, 'models', () => this.stageModels(s));
      s.cursor = { ...s.cursor, stage: 'finalize' };
      await this.commit(s, s.cursor, {
        stage: 'finalize',
        done: s.cursor.total,
        total: s.cursor.total,
      });
    }
    if (s.cursor.stage === 'finalize') {
      await this.checkStop(s);
      await this.timed(s, 'finalize', () => this.stageFinalize(s));
      s.cursor = { ...s.cursor, stage: 'report' };
      await this.commit(s, s.cursor, {
        stage: 'report',
        done: s.cursor.total,
        total: s.cursor.total,
      });
    }
  }

  /**
   * Own tables only, no shop write, no download: source rows of every wanted
   * address, guard and preview counts. A dry run adds the sample check.
   */
  private async stagePlan(s: Session): Promise<void> {
    const { connection, run } = s.input;
    if (s.options.retry_failed && !s.dry) {
      const n = await this.store.retryFailed(connection.id);
      if (n > 0)
        this.logger.log(`Run ${run.id}: ${n} failed sources queued again`);
    }
    if (s.queued.mode === 'copy') await this.checkLost(s);

    const toDownload: string[] = [];
    const total = await this.store.countModels(s.filter);
    for (let skip = 0; ; skip += MEDIA_PLAN_BATCH_MODELS) {
      await this.checkStop(s);
      const data = await this.loadBatch(s, skip, MEDIA_PLAN_BATCH_MODELS);
      if (!data.models.length) break;
      for (const model of data.models) {
        const wanted = data.wanted.get(model.supplier_code)!;
        const outcome = this.planOne(s, model, wanted, data);
        this.countPreview(s, wanted, outcome, data, toDownload);
      }
      await this.commit(s, undefined, {
        stage: 'plan',
        done: Math.min(total, skip + data.models.length),
        total,
      });
      if (data.models.length < MEDIA_PLAN_BATCH_MODELS) break;
    }
    if (s.whole && !s.dry && s.queued.mode !== 'off') {
      await this.store.markUnwanted(connection.id, run.id);
    }
    s.guard.imported_models = await this.store.countImported(
      connection.id,
      connection.store_id,
    );
    s.guards = evaluateMediaGuards(s.guard, s.queued.mode);
    s.m.guards = s.guards.map((g) => g.code);
    if (s.dry) {
      if (s.options.sample_check && s.queued.mode === 'copy') {
        await this.sampleCheck(s, toDownload);
      }
      return;
    }
    const blocked = s.guards.filter((g) => g.blocking);
    if (blocked.length) {
      s.pending.push({
        code: 'GUARD_MEDIA_REMOVAL',
        ref: null,
        message: `The plan would remove ${s.guard.removed_refs} of ${s.guard.sync_refs} supplier pictures (${s.guard.featured_lost} main pictures); nothing was written`,
      });
      throw new MediaStop(
        'failed',
        'GUARD_MEDIA_REMOVAL: the plan would remove too many supplier pictures; nothing was written',
      );
    }
    if (s.queued.mode === 'copy') {
      const budget = await this.budgetFor(s);
      if (budget.quotaExceeded()) {
        s.pending.push({
          code: 'MEDIA_QUOTA',
          ref: null,
          message:
            'The stored media of this connection already reach the quota; nothing was downloaded',
        });
        throw new MediaStop(
          'failed',
          'MEDIA_QUOTA: the stored media already reach the quota of this connection',
        );
      }
    }
  }

  /** Blobs whose largest file is gone from storage become LOST (6.3). */
  private async checkLost(s: Session): Promise<void> {
    const storeId = s.input.connection.store_id;
    const blobs = await this.store.storedBlobs(storeId);
    if (!blobs.length) return;
    const keys = new Set(await this.media.list(storeId, s.input.signal));
    if (s.input.signal.aborted) return;
    const lost = blobs
      .filter((b) => {
        const address = blobAddress(b);
        return address === null || !keys.has(address.slice(1));
      })
      .map((b) => b.id);
    if (!lost.length) return;
    const n = await this.store.markLost(storeId, lost);
    if (n > 0) {
      s.pending.push({
        code: 'MEDIA_LOST',
        ref: null,
        message: `${n} stored pictures were missing from storage; they are fetched again`,
      });
    }
  }

  private async sampleCheck(s: Session, urls: string[]): Promise<void> {
    const sizes: number[] = [];
    for (const url of urls.slice(0, MEDIA_SAMPLE_FILES)) {
      await this.checkStop(s);
      if (s.lastFetchAt !== null) await this.sleep(s.queued.pause_ms);
      const res = await this.fetcher.sample(url, {
        hosts: s.hosts,
        maxBytes: MEDIA_SAMPLE_BYTES,
        signal: s.input.signal,
      });
      s.lastFetchAt = this.now();
      if (res?.content_length) sizes.push(res.content_length);
    }
    if (!sizes.length) return;
    const avg = Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length);
    s.preview.sample = { files: sizes.length, avg_bytes: avg };
    s.preview.estimated_bytes = avg * s.preview.to_download;
  }

  private async budgetFor(s: Session): Promise<MediaBudget> {
    if (s.budget) return s.budget;
    const { connection } = s.input;
    const now = this.now();
    s.budget = new MediaBudget({
      max_files: s.options.max_files,
      daily_mb: s.queued.daily_mb,
      quota_mb: s.queued.quota_mb,
      files_done: s.m.files_downloaded,
      bytes_done: s.m.bytes_downloaded,
      fetched_24h: await this.ledger.bytesFetchedSince(
        connection.id,
        new Date(now - DAY_MS),
      ),
      stored: await this.ledger.bytesStored(connection.store_id),
      started_at: now,
    });
    return s.budget;
  }

  private async stageModels(s: Session): Promise<void> {
    const { total } = s.cursor;
    const batches = Math.ceil(total / MEDIA_WORK_BATCH_MODELS);
    const first = s.cursor.batch_i;
    for (let i = first; i < batches; i++) {
      await this.checkStop(s);
      if (i > first && (await s.input.storeGate()) !== 'ok') {
        s.pending.push({
          code: 'GUARD_APP_OFF',
          ref: null,
          message:
            'The supplier sync app was switched off for this store while the run was writing; the run stopped',
        });
        throw new MediaStop(
          'failed',
          'SUPPLIER_APP_OFF: the supplier sync app is no longer in effect for this store; the run stopped',
        );
      }
      const data = await this.loadBatch(
        s,
        i * MEDIA_WORK_BATCH_MODELS,
        MEDIA_WORK_BATCH_MODELS,
      );
      if (!data.models.length) break;
      if (s.queued.mode === 'copy') await this.fetchBatch(s, data);
      await this.writeBatch(s, data);
      const done = Math.min(total, (i + 1) * MEDIA_WORK_BATCH_MODELS);
      s.cursor = {
        ...s.cursor,
        batch_i: i + 1,
        files_done: s.m.files_downloaded,
        bytes_done: s.m.bytes_downloaded,
      };
      await this.commit(s, s.cursor, this.progress(s, 'models', done, total));
      this.logger.log(
        `Run ${s.input.run.id} media batch ${i + 1}/${batches}: ${done}/${total} models`,
      );
      await this.tuning.afterBatch?.(i);
    }
  }

  private progress(s: Session, stage: string, done: number, total: number) {
    return {
      stage,
      done,
      total,
      files_done: s.m.files_downloaded,
      bytes_done: s.m.bytes_downloaded,
      budget_reached: s.m.budget_reached,
    };
  }

  /** Models, variants, wanted sets, source rows, stored addresses, shop rows of one batch. */
  private async loadBatch(
    s: Session,
    skip: number,
    take: number,
  ): Promise<BatchData> {
    const { connection, run } = s.input;
    const models = await this.store.modelBatch(s.filter, skip, take);
    const wanted = new Map<string, WantedModelMedia>();
    const sources = new Map<string, MediaSourceRow>();
    const addresses = new Map<string, string>();
    const shop = new Map<string, MediaShopState>();
    if (!models.length) return { models, wanted, sources, addresses, shop };
    const variants: Map<string, MediaVariantRow[]> =
      await this.store.variantsOf(
        connection.id,
        models.map((x) => x.supplier_code),
      );
    const urls: string[] = [];
    for (const model of models) {
      const w = wantedMedia(
        { supplier_code: model.supplier_code, raw: model.raw },
        variants.get(model.supplier_code) ?? [],
        {
          mode: s.queued.mode,
          gallery_cap: s.queued.gallery_cap,
          hosts: s.hosts,
          apiHosts: s.apiHosts,
        },
        readMediaApplied(model.media_applied),
      );
      wanted.set(model.supplier_code, w);
      if (s.queued.mode !== 'off') urls.push(...wantedUrls(w));
    }
    // Adopted phase 2 pilot rows carry supplier addresses: their source rows
    // are found (or planned) too, so ownership can name them.
    const rows = await this.ledger.planSources({
      connection_id: connection.id,
      store_id: connection.store_id,
      run_id: run.id,
      urls,
    });
    for (const [url, row] of rows) sources.set(url, row);
    await this.resolveAddresses(sources, addresses);
    const productIds = models
      .map((x) => x.product_id)
      .filter((id): id is string => !!id);
    for (const [id, state] of await this.shopReader.read(
      s.creatorId,
      productIds,
    )) {
      shop.set(id, state);
    }
    return { models, wanted, sources, addresses, shop };
  }

  private async resolveAddresses(
    sources: Map<string, MediaSourceRow>,
    addresses: Map<string, string>,
  ): Promise<void> {
    const blobIds = [...sources.values()]
      .map((r) => r.blob_id)
      .filter((id): id is string => !!id && !addresses.has(id));
    for (const blob of await this.store.blobsByIds(blobIds)) {
      const address = blobAddress(blob);
      if (address && blob.state === 'STORED') addresses.set(blob.id, address);
    }
  }

  private planOne(
    s: Session,
    model: MediaModelRow,
    wanted: WantedModelMedia,
    data: BatchData,
    shopOverride?: MediaShopState | null,
  ): MediaPlanOutcome {
    const planner = new Map<string, PlannerSource>();
    for (const [url, row] of data.sources) {
      planner.set(url, {
        id: row.id,
        status: row.status as PlannerSource['status'],
        address:
          s.queued.mode === 'link'
            ? url
            : row.blob_id
              ? (data.addresses.get(row.blob_id) ?? null)
              : null,
      });
    }
    const shop =
      shopOverride !== undefined
        ? shopOverride
        : model.product_id
          ? (data.shop.get(model.product_id) ?? null)
          : null;
    return planModelMedia({
      mode: s.queued.mode,
      wanted,
      sources: planner,
      applied: readMediaApplied(model.media_applied),
      lock: readMediaLock(model.media_lock),
      previous_hash: model.media_hash,
      imported: importFacts(model.applied),
      shop,
      media_host_suffixes: s.suffixes,
      removals_allowed: s.removalsAllowed,
    });
  }

  private countPreview(
    s: Session,
    wanted: WantedModelMedia,
    outcome: MediaPlanOutcome,
    data: BatchData,
    toDownload: string[],
  ): void {
    const p = s.preview;
    p.models += 1;
    p.refused += wanted.refused;
    p.swatch_images += wanted.swatch_images;
    s.m.refused += s.dry ? wanted.refused : 0;
    s.m.swatch_images += s.dry ? wanted.swatch_images : 0;
    if (s.queued.mode === 'copy') {
      for (const url of wantedUrls(wanted)) {
        const row = data.sources.get(url);
        // Distinct addresses: one shared by several models is one file.
        if (row?.status === 'STORED') {
          if (!s.once.has(`stored:${url}`)) {
            s.once.add(`stored:${url}`);
            p.already_stored += 1;
          }
        } else if (
          !row ||
          row.status === 'PENDING' ||
          row.status === 'FETCHING'
        ) {
          if (!s.once.has(`download:${url}`)) {
            s.once.add(`download:${url}`);
            if (toDownload.length < MEDIA_SAMPLE_FILES) toDownload.push(url);
            p.to_download += 1;
          }
        }
      }
    }
    const g = outcome.guard;
    if (g.had_media) s.guard.models_with_media += 1;
    s.guard.sync_refs += g.sync_refs;
    s.guard.removed_refs += g.removed_refs;
    if (g.loses_featured) s.guard.featured_lost += 1;
    p.removals += g.removed_refs;
    p.featured_lost += g.loses_featured ? 1 : 0;
    if (outcome.action === 'LOCKED') p.locked += 1;
    else if (outcome.action === 'WAITING') p.waiting += 1;
    else if (outcome.action === 'WRITE') p.write += 1;
    else p.unchanged += 1;
  }

  // -- Fetch (copy mode) ---------------------------------------------------------------

  private async fetchBatch(s: Session, data: BatchData): Promise<void> {
    if (s.fetchStop) return;
    const budget = await this.budgetFor(s);
    const now = this.now();
    const recheckBefore =
      s.queued.recheck_days > 0 ? now - s.queued.recheck_days * DAY_MS : null;
    const done = new Set<string>();
    for (const model of data.models) {
      const wanted = data.wanted.get(model.supplier_code)!;
      if (readMediaLock(model.media_lock)) continue;
      const items: Array<{ url: string; role: MediaRole }> = [];
      for (const item of [
        ...wanted.gallery,
        ...wanted.colors,
        ...wanted.size_chart,
      ]) {
        if (!items.some((x) => x.url === item.url))
          items.push({ url: item.url, role: item.role });
      }
      for (const { url, role } of items) {
        if (done.has(url)) continue;
        done.add(url);
        const row = data.sources.get(url);
        if (!row) continue;
        let recheck = false;
        if (row.status === 'STORED') {
          const checked = (row.checked_at ?? row.fetched_at)?.getTime() ?? 0;
          recheck =
            s.options.recheck &&
            recheckBefore !== null &&
            checked < recheckBefore &&
            budget.recheckAllowed();
          if (!recheck) {
            s.m.reused_by_address += 1;
            continue;
          }
        } else if (row.status === 'FETCHING') {
          if (row.attempts >= MEDIA_POISON_ATTEMPTS) {
            await this.store.quarantine(row.id);
            row.status = 'QUARANTINED';
            this.issue(s, 'MEDIA_POISON', model.supplier_code, url);
            continue;
          }
        } else if (row.status !== 'PENDING') {
          continue;
        }
        const reason = budget.blocked(this.now());
        if (reason) {
          s.fetchStop = reason;
          s.m.budget_reached = reason;
          if (reason === 'quota') {
            this.issueOnce(
              s,
              'MEDIA_QUOTA',
              null,
              'The stored media reached the quota of this connection; fetching stopped',
            );
          } else {
            this.issueOnce(
              s,
              'MEDIA_BUDGET_REACHED',
              null,
              `The ${reason} budget of this run was reached; the next run continues`,
            );
          }
          return;
        }
        if (recheck) budget.recordRecheck();
        await this.fetchOne(
          s,
          budget,
          row,
          url,
          role,
          recheck,
          model.supplier_code,
          data,
        );
        s.filesSinceCommit += 1;
        if (s.filesSinceCommit >= MEDIA_CURSOR_EVERY_FILES) {
          s.filesSinceCommit = 0;
          await this.commit(s, {
            ...s.cursor,
            files_done: s.m.files_downloaded,
            bytes_done: s.m.bytes_downloaded,
          });
        }
      }
    }
  }

  private async fetchOne(
    s: Session,
    budget: MediaBudget,
    row: MediaSourceRow,
    url: string,
    role: MediaRole,
    recheck: boolean,
    modelCode: string,
    data: BatchData,
  ): Promise<void> {
    const { run, owner, signal, connection } = s.input;
    const storeId = connection.store_id;
    if (s.lastFetchAt !== null) await this.sleep(s.queued.pause_ms);
    await this.checkStop(s);
    // Committed BEFORE the download and the decode (poison file rule).
    if (!recheck) {
      await this.ledger.markFetching(row.id, owner, run.id);
      row.attempts += 1;
    }
    const { result, rate_limited } = await fetchWithRetry(
      this.fetcher,
      url,
      {
        hosts: s.hosts,
        validators: recheck
          ? { etag: row.http_etag, last_modified: row.http_last_modified }
          : null,
        signal,
      },
      { sleep: (ms) => this.sleep(ms) },
    );
    s.lastFetchAt = this.now();
    this.sample(s.times.download, result.ms);
    const stop = s.streaks.record(result, rate_limited);

    if (result.kind === 'not_modified') {
      await this.store.markChecked(row.id);
      s.m.rechecked += 1;
    } else if (result.kind === 'gone') {
      // A copy we already hold (blob_id kept) stays in use: the ledger
      // still lists the picture, and our copy is the reason to copy.
      await this.ledger.markSource(row.id, 'SOURCE_GONE', 'MEDIA_SOURCE_GONE');
      row.status = 'SOURCE_GONE';
      this.issue(s, 'MEDIA_SOURCE_GONE', modelCode, url);
    } else if (result.kind === 'failed') {
      if (recheck) {
        await this.store.markChecked(row.id);
      } else {
        const status = result.code === 'MEDIA_TOO_SMALL' ? 'SKIPPED' : 'FAILED';
        await this.ledger.markSource(row.id, status, result.code);
        row.status = status;
      }
      this.issue(s, result.code, modelCode, url);
    } else {
      budget.recordDownload(result.bytes.length);
      s.m.files_downloaded += 1;
      s.m.bytes_downloaded += result.bytes.length;
      if (recheck) s.m.rechecked += 1;
      const started = this.now();
      const pipe = await this.pipeline.process(result.bytes, { role, signal });
      this.sample(s.times.encode, this.now() - started);
      if (!pipe.ok) {
        s.streaks.recordDecodeFailure();
        if (recheck) await this.store.markChecked(row.id);
        else {
          const status = pipe.code === 'MEDIA_TOO_SMALL' ? 'SKIPPED' : 'FAILED';
          await this.ledger.markSource(row.id, status, pipe.code);
          row.status = status;
        }
        this.issue(s, pipe.code, modelCode, url);
      } else {
        let written = 0;
        for (const enc of pipe.encoded) {
          const key = this.media.keyFor(storeId, pipe.sha256, enc.width);
          if (await this.media.exists(storeId, key)) continue;
          await this.media.put(storeId, key, enc.body);
          written += enc.body.length;
        }
        const blob = await this.ledger.storeBlob({
          source_id: row.id,
          store_id: storeId,
          run_id: run.id,
          owner,
          sha256: pipe.sha256,
          key_base: mediaKeyBase(storeId, pipe.sha256),
          widths: pipe.encoded.map((e) => e.width),
          bytes_total: pipe.encoded.reduce((a, e) => a + e.body.length, 0),
          bytes_source: result.bytes.length,
          width: pipe.width,
          height: pipe.height,
          validators: result.validators,
        });
        if (written === 0) s.m.reused_by_content += 1;
        s.m.bytes_stored += written;
        budget.recordStored(written);
        row.status = 'STORED';
        row.blob_id = blob.id;
        const address = blobAddress(blob);
        if (address) data.addresses.set(blob.id, address);
        await this.tuning.afterFile?.(row.id);
      }
    }
    if (stop) {
      s.pending.push({
        code: stop,
        ref: null,
        message:
          stop === 'MEDIA_RATE_LIMITED'
            ? 'The media host answered "too many requests" three times; the run stopped'
            : 'Too many files in a row could not be downloaded; the run stopped',
      });
      throw new MediaStop(
        'failed',
        stop === 'MEDIA_RATE_LIMITED'
          ? 'MEDIA_RATE_LIMITED: the media host asked us to slow down three times; the run stopped'
          : 'MEDIA_FAILURE_STREAK: too many files in a row could not be downloaded; the run stopped',
      );
    }
  }

  // -- Write -----------------------------------------------------------------------------

  private async writeBatch(s: Session, data: BatchData): Promise<void> {
    const { connection, run } = s.input;
    const outcomes: MediaOutcome[] = [];
    const listed: string[] = [];
    let stop: MediaStop | null = null;
    for (const model of data.models) {
      const wanted = data.wanted.get(model.supplier_code)!;
      if (!s.dry) {
        s.m.refused += wanted.refused;
        s.m.swatch_images += wanted.swatch_images;
      }
      let outcome = this.planOne(s, model, wanted, data);
      this.pushPlanIssues(s, model.supplier_code, outcome);
      if (outcome.action !== 'WRITE') {
        if (outcome.action === 'WAITING') s.m.remaining += outcome.pending;
        s.m.models[outcome.action] += 1;
        outcomes.push({
          model_code: model.supplier_code,
          action: outcome.action,
          applied: outcome.action === 'WAITING' ? outcome.ledger : null,
        });
        continue;
      }
      try {
        await this.checkStop(s);
      } catch (e) {
        if (!(e instanceof MediaStop)) throw e;
        stop = e;
        break;
      }
      const shopState = data.shop.get(outcome.plan.product_id);
      if (outcome.shop_change && shopState?.status === 'PUBLISHED') {
        await this.markPublicPending(s);
      }
      const scope = {
        run_id: run.id,
        owner: s.input.owner,
        store_id: connection.store_id,
        creator_id: s.creatorId,
        connection_id: connection.id,
      };
      let result = await this.writer.writeModel(scope, outcome.plan);
      if (result.action === 'ERROR' && result.code === 'WRITE_LOCK_TIMEOUT') {
        await this.sleep(WRITE_RETRY_WAIT_MS);
        const fresh = await this.shopReader.read(s.creatorId, [
          outcome.plan.product_id,
        ]);
        outcome = this.planOne(
          s,
          model,
          wanted,
          data,
          fresh.get(outcome.plan.product_id) ?? null,
        );
        if (outcome.action === 'WRITE') {
          result = await this.writer.writeModel(scope, outcome.plan);
        } else {
          result = {
            action: outcome.action === 'LOCKED' ? 'LOCKED' : 'UNCHANGED',
            published: false,
          };
        }
      }
      if (result.action === 'ERROR') {
        s.writeFailures += 1;
        s.m.models.ERROR += 1;
        outcomes.push({ model_code: model.supplier_code, action: 'ERROR' });
        const lock = result.code === 'WRITE_LOCK_TIMEOUT';
        s.pending.push({
          code: lock ? 'WRITE_LOCK_TIMEOUT' : 'WRITE_FAILED',
          ref: model.supplier_code,
          message: lock
            ? 'The pictures of this model could not be written: another change held its rows. The next run writes them.'
            : 'The pictures of this model could not be written. Nothing was written for it.',
        });
        if (s.writeFailures >= MAX_WRITE_FAILURE_STREAK) {
          stop = new MediaStop(
            'failed',
            `${result.code}: ${MAX_WRITE_FAILURE_STREAK} models in a row could not be written; the run stopped`,
          );
          break;
        }
      } else {
        s.writeFailures = 0;
        s.m.models[result.action as MediaModelAction] += 1;
        if (result.published) {
          s.publicChanged = true;
          listed.push(
            outcome.action === 'WRITE'
              ? outcome.plan.product_id
              : model.product_id!,
          );
        }
      }
      await this.commit(s);
      await this.tuning.afterModel?.(model.supplier_code);
      await this.sleep(s.queued.write_pause_ms);
    }
    await this.store.markOutcomes(
      connection.id,
      connection.store_id,
      run.id,
      outcomes,
    );
    if (listed.length) await this.reindex(s, connection.store_id, listed);
    if (stop) {
      await this.commit(s);
      throw stop;
    }
  }

  private pushPlanIssues(
    s: Session,
    modelCode: string,
    outcome: MediaPlanOutcome,
  ): void {
    for (const i of outcome.issues) {
      const text =
        i.code === 'MEDIA_URL_REFUSED'
          ? `${i.count} picture addresses were refused by the media address rules`
          : i.code === 'MEDIA_OWNER_REMOVED'
            ? `${i.count} pictures removed or changed by the owner are not added again`
            : i.code === 'COLOR_VALUE_UNMAPPED'
              ? `${i.count} colours have no option value to attach a picture to`
              : i.code === 'MEDIA_LOCKED'
                ? 'The owner manages the pictures of this model; nothing was written'
                : i.code === 'MEDIA_MODEL_CAPPED'
                  ? 'The model has more pictures than the cap; some were left out'
                  : i.code === 'COLOR_IMAGE_VARIES'
                    ? 'Variants of one colour carry different pictures; the first was taken'
                    : `${i.count} occurrences`;
      s.pending.push({ code: i.code, ref: modelCode, message: text });
    }
  }

  // -- Finalize ------------------------------------------------------------------------

  private async stageFinalize(s: Session): Promise<void> {
    const storeId = s.input.connection.store_id;
    if (s.whole || s.queued.mode === 'off') {
      s.unreferenced = await this.store.markUnreferenced(storeId);
    }
    if (s.options.purge !== 'none') {
      s.purge = await this.purger.run({
        store_id: storeId,
        mode: s.options.purge,
        now: new Date(this.now()),
        signal: s.input.signal,
      });
      if (s.purge.denied > 0) {
        s.pending.push({
          code: 'MEDIA_DELETE_DENIED',
          ref: null,
          message: `${s.purge.denied} stored pictures could not be deleted with this storage key; the platform admin deletes them`,
        });
      }
    }
  }

  // -- Run row, stops, cache -----------------------------------------------------------

  private async checkStop(s: Session): Promise<void> {
    const { signal, run, owner } = s.input;
    if (signal.aborted) {
      throw new MediaStop(
        signal.reason === 'shutdown' ? 'shutdown' : 'cancelled',
      );
    }
    const check = await this.store.checkRun(run.id, owner);
    if (check === 'lost') throw new RunLostError();
    if (check === 'cancelled') throw new MediaStop('cancelled');
  }

  private async commit(
    s: Session,
    cursor?: MediaCursor,
    progress?:
      | ReturnType<MediaExecutor['progress']>
      | { stage: string; done: number; total: number },
  ): Promise<void> {
    const issues = s.pending;
    s.pending = [];
    await this.store.commit(s.input.run, s.input.owner, {
      stats: s.stats,
      issues,
      cursor,
      progress,
    });
  }

  private async saveQuietly(s: Session): Promise<void> {
    try {
      await this.commit(s);
    } catch {
      // The run still ends with its status and error text.
    }
  }

  private async markPublicPending(s: Session): Promise<void> {
    if (s.m.public_pending) return;
    s.m.public_pending = true;
    await this.commit(s);
  }

  private async reindex(
    s: Session,
    storeId: string,
    productIds: string[],
  ): Promise<void> {
    try {
      await this.listing.rebuildProducts(storeId, productIds);
      s.m.index_products += productIds.length;
    } catch (e) {
      this.logger.warn(
        `Run ${s.input.run.id}: listing index batch failed (${e instanceof Error ? e.name : 'Error'})`,
      );
    }
  }

  /** One storefront flush per run, only after a public write. */
  private async revalidate(s: Session): Promise<void> {
    if (!s.publicChanged && !s.m.public_pending) return;
    try {
      await this.revalidation.storeChanged(s.input.connection.store_id);
      s.m.revalidated = true;
      s.m.public_pending = false;
      s.publicChanged = false;
      await this.saveQuietly(s);
    } catch (e) {
      this.logger.warn(
        `Run ${s.input.run.id}: storefront revalidation failed (${e instanceof Error ? e.name : 'Error'})`,
      );
    }
  }

  private issue(
    s: Session,
    code: MediaIssueCode,
    modelCode: string,
    url: string,
  ): void {
    const file = mediaFileName(url);
    const level = MEDIA_ISSUE_LEVEL[code];
    s.pending.push({
      code,
      ref: modelCode,
      message: `${level === 'INFO' ? 'Note' : 'Picture'} ${file}: ${code}`,
    });
  }

  private issueOnce(
    s: Session,
    code: MediaIssueCode,
    ref: string | null,
    message: string,
  ): void {
    if (s.once.has(code)) return;
    s.once.add(code);
    s.pending.push({ code, ref, message });
  }

  private sample(list: number[], ms: number): void {
    if (list.length < TIME_SAMPLES_MAX) list.push(Math.max(0, ms));
  }

  private async timed<T>(
    s: Session,
    stage: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const started = this.now();
    try {
      return await fn();
    } finally {
      s.stageMs[stage] =
        (s.stageMs[stage] ?? 0) + Math.max(0, this.now() - started);
    }
  }

  private async buildReport(
    s: Session,
    failedCode: string | null,
  ): Promise<{ report: Record<string, unknown>; bytes: number }> {
    const { connection, run } = s.input;
    let models = { WRITE: 0, UNCHANGED: 0, LOCKED: 0, WAITING: 0, ERROR: 0 };
    let sources: Record<string, number> = {};
    try {
      if (!s.dry)
        models = await this.store.outcomeCounts(connection.id, run.id);
      sources = await this.store.sourceCounts(connection.id);
      s.m.sources = sources;
    } catch {
      // A report without the counts is still a report.
    }
    return buildMediaReport({
      connector: connection.connector_key,
      environment: s.queued.environment,
      mode: s.queued.mode,
      dry: s.dry,
      pilot: s.pilot,
      options: s.options,
      stats: s.m,
      models: s.dry ? s.m.models : models,
      sources,
      guards: s.guards,
      preview: s.dry ? s.preview : null,
      purge: s.purge,
      failed_code: failedCode,
      stage_ms: s.stageMs,
      times: s.times,
      unreferenced: s.unreferenced,
    });
  }
}
