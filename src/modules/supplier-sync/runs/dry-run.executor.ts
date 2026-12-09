import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { redactSupplierSecrets } from '../connection/credentials.util';
import {
  ConnectorRegistry,
  defaultSupplierHttpFactory,
  SUPPLIER_HTTP_FACTORY,
  type SupplierHttpFactory,
} from '../connectors/connector-registry';
import { sourceHash } from '../connectors/normalize.util';
import { SupplierBudget } from '../connectors/supplier-budget';
import type {
  ConnectorContext,
  ModelText,
  NormalizedModel,
  NormalizedVariant,
  SupplierConnector,
  SupplierCredentials,
  VariantText,
} from '../connectors/supplier-connector';
import {
  SupplierError,
  SupplierShapeError,
} from '../connectors/supplier-errors';
import {
  CALL_RETRY_RESERVE,
  CURSOR_MAX_BYTES,
  MAX_CALLS_PER_RUN,
  MAX_ISSUES_PER_RUN,
  STOCK_SAMPLE_SIZE,
  type ConnectionConfig,
  type IssueLevel,
  type RunOptions,
} from '../supplier-sync.constants';
import { resolveConfig, resolveRunOptions } from '../supplier-sync.views';
import {
  LedgerWriter,
  type LedgerCategory,
  type LedgerModel,
  type LedgerScope,
  type LedgerVariant,
} from './ledger-writer';
import type { ClaimedRun } from './run-claim.service';
import { ReportBuilder, type ReportMeta } from './run-report';
import {
  plannedCalls,
  restoreCursor,
  restoreRunStats,
  RunSink,
  type DiffCounts,
  type PendingIssue,
  type RunCursor,
  type RunStats,
} from './run-state';

/** Test hooks of the executor (pause without waiting, fixed sampling). */
export interface RunTuning {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Call cap of the run (default: MAX_CALLS_PER_RUN). */
  maxCalls?: number;
  /** Called after a details batch is committed (crash simulation). */
  afterBatch?: (batchIndex: number) => void | Promise<void>;
}
export const SUPPLIER_RUN_TUNING = Symbol('SUPPLIER_RUN_TUNING');

export interface ExecuteInput {
  run: ClaimedRun;
  connection: {
    id: string;
    store_id: string;
    connector_key: string;
    config: unknown;
  };
  creds: SupplierCredentials;
  /** RunClaimService.owner(): every write checks the run is still ours. */
  owner: string;
  /** Cancel / shutdown (reason 'shutdown' hands the run back). */
  signal: AbortSignal;
}

export interface ExecuteResult {
  status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  error: string | null;
  stats: RunStats;
  report: Record<string, unknown> | null;
  reportBytes: number | null;
}

/** The run row is no longer RUNNING under this runner: stop writing. */
export class RunLostError extends Error {
  constructor() {
    super('The run is no longer owned by this runner');
    this.name = 'RunLostError';
  }
}

interface MergedModel {
  first: NormalizedModel;
  text: Record<string, ModelText>;
  categoryIds: Set<string>;
  outlet: boolean | null;
}

interface MergedVariant {
  first: NormalizedVariant;
  text: Record<string, VariantText>;
  outlet: boolean | null;
}

interface Session {
  input: ExecuteInput;
  connector: SupplierConnector;
  config: ConnectionConfig;
  options: RunOptions;
  scope: LedgerScope;
  stats: RunStats;
  sink: RunSink;
  ctx: ConnectorContext;
}

const LEVEL_RANK: Record<IssueLevel, number> = { ERROR: 0, WARN: 1, INFO: 2 };
const PAGE = 1000;

function addDiff(into: DiffCounts, d: DiffCounts): void {
  into.new += d.new;
  into.changed += d.changed;
  into.unchanged += d.unchanged;
  into.missing += d.missing;
}

/**
 * Executes one dry run (design section 4): login, categories, model list
 * (streamed), details in batches, one stock sample, MISSING marks, report.
 *
 * It writes ONLY the supplier ledger (SupplierModel, SupplierVariant,
 * SupplierCategoryMap), the run row and its issues. "Dry" means: no shop
 * table is written. No product is created or changed.
 *
 * Provided only by SupplierRunnerModule: the live API never executes a run.
 */
@Injectable()
export class DryRunExecutor {
  private readonly httpFactory: SupplierHttpFactory;
  private readonly tuning: RunTuning;

  constructor(
    private readonly prisma: PrismaService,
    private readonly connectors: ConnectorRegistry,
    private readonly ledger: LedgerWriter,
    @Optional()
    @Inject(SUPPLIER_HTTP_FACTORY)
    httpFactory?: SupplierHttpFactory,
    @Optional() @Inject(SUPPLIER_RUN_TUNING) tuning?: RunTuning,
  ) {
    this.httpFactory = httpFactory ?? defaultSupplierHttpFactory;
    this.tuning = tuning ?? {};
  }

  async execute(input: ExecuteInput): Promise<ExecuteResult> {
    const { run, connection, creds, signal } = input;
    const stats = restoreRunStats(run.stats);
    const connector = this.connectors.find(connection.connector_key);
    if (!connector) {
      return {
        status: 'FAILED',
        error:
          'SUPPLIER_CONNECTOR_UNKNOWN: the connector of this connection is not registered',
        stats,
        report: null,
        reportBytes: null,
      };
    }
    const caps = connector.capabilities();
    const config = resolveConfig(connection.config, caps);
    const options = resolveRunOptions(run.options, config);
    const budget = new SupplierBudget({
      pauseMs: config.pause_ms,
      maxCalls: this.tuning.maxCalls,
      stats: stats.calls,
      signal,
      sleep: this.tuning.sleep,
    });
    const http = this.httpFactory(connector);
    const sink = new RunSink(stats);
    const session: Session = {
      input,
      connector,
      config,
      options,
      scope: {
        connectionId: connection.id,
        storeId: connection.store_id,
        runId: run.id,
      },
      stats,
      sink,
      ctx: {
        http,
        budget,
        token: connector.createTokenSource(creds, http, budget, signal),
        catalog: config.catalog,
        signal,
        issue: sink.issue,
        observe: sink.observe,
      },
    };
    const secrets = [creds.username, creds.password];
    const meta = (complete: boolean, failed?: string): ReportMeta => ({
      connector: connector.key,
      catalog: config.catalog,
      langs: options.langs,
      outlet_mode: options.outlet,
      complete,
      model_limit: options.model_limit,
      shapes_source: caps.shapesSource,
      currency: caps.priceCurrency,
      failed_code: failed ?? null,
    });

    try {
      const complete = await this.runStages(session);
      const built = await this.buildReport(session, meta(complete));
      return {
        status: 'SUCCEEDED',
        error: null,
        stats,
        report: built.report,
        reportBytes: built.bytes,
      };
    } catch (e) {
      if (e instanceof RunLostError) throw e;
      if (e instanceof SupplierError && e.code === 'SUPPLIER_CANCELLED') {
        // A shutdown hands the run back; the runner decides.
        if (e.shutdown) throw e;
        return {
          status: 'CANCELLED',
          error: null,
          stats,
          report: null,
          reportBytes: null,
        };
      }
      let code = 'INTERNAL_ERROR';
      let text: string;
      if (e instanceof SupplierError) {
        code = e.code;
        text = e.safeMessage;
        if (e instanceof SupplierShapeError) stats.shape.fatal = e.detail;
      } else {
        // Only the error class: a message could carry row data.
        text = e instanceof Error ? e.name : 'Error';
      }
      const error = redactSupplierSecrets(`${code}: ${text}`, secrets);
      // The issues collected up to the failure explain it (e.g. the rows
      // that did not fit): stored best effort, in their own transaction.
      try {
        await this.prisma.$transaction(async (tx) => {
          await this.storeIssues(tx, session, sink.take());
          const res = await tx.supplierSyncRun.updateMany({
            where: {
              id: run.id,
              status: 'RUNNING',
              claimed_by: input.owner,
            },
            data: { issue_count: stats.issues.total },
          });
          if (res.count !== 1) throw new RunLostError();
        });
      } catch {
        // The run still ends FAILED with its error text.
      }
      // The ledger keeps what earlier batches wrote; the report says where
      // the run stopped.
      let report: Record<string, unknown> | null = null;
      let reportBytes: number | null = null;
      try {
        const built = await this.buildReport(session, meta(false, code));
        report = built.report;
        reportBytes = built.bytes;
      } catch {
        // A failed run without a report is still a failed run.
      }
      return { status: 'FAILED', error, stats, report, reportBytes };
    }
  }

  // -- Stages ----------------------------------------------------------------

  /** Runs from the stored resume point. Returns whether the run was complete. */
  private async runStages(s: Session): Promise<boolean> {
    let cursor: RunCursor = restoreCursor(s.input.run.cursor);

    if (cursor.stage === 'categories') {
      await this.progress(s, { stage: 'token', done: 0, total: 0 });
      await this.checkStop(s);
      await s.ctx.token.get();
      await this.progress(s, { stage: 'categories', done: 0, total: 0 });
      cursor = await this.stageCategories(s);
    }
    if (cursor.stage === 'list') cursor = await this.stageList(s);
    if (cursor.stage === 'details') cursor = await this.stageDetails(s, cursor);
    if (cursor.stage === 'stock') cursor = await this.stageStock(s, cursor);
    // Rows the run did not see become MISSING only when it read everything:
    // no model limit, and outlet items were not left out on purpose.
    const complete =
      s.options.model_limit === null && s.options.outlet !== 'exclude';
    if (cursor.stage === 'finalize') {
      const total = cursor.total;
      await this.checkStop(s);
      await this.prisma.$transaction(async (tx) => {
        if (complete) {
          const missing = await this.ledger.markMissing(tx, s.scope);
          s.stats.ledger.models.missing += missing.models;
          s.stats.ledger.variants.missing += missing.variants;
          s.stats.ledger.categories.missing += missing.categories;
        }
        await this.commit(tx, s, {
          cursor: { stage: 'report', total },
          progress: { stage: 'finalize', done: total, total },
        });
      });
    }
    return complete;
  }

  private async stageCategories(s: Session): Promise<RunCursor> {
    const merged = new Map<
      string,
      { parent: string | null; names: Record<string, string | null> }
    >();
    for (const lang of s.options.langs) {
      await this.checkStop(s);
      for (const c of await s.connector.fetchCategories(s.ctx, lang)) {
        const entry = merged.get(c.id) ?? { parent: c.parent_id, names: {} };
        entry.names[lang] = c.name_src;
        merged.set(c.id, entry);
      }
    }
    const rows: LedgerCategory[] = [...merged].map(([id, c]) => ({
      supplier_cat_id: id,
      parent_cat_id: c.parent,
      name_src: c.names,
      source_hash: sourceHash({ id, parent: c.parent, names: c.names }),
    }));
    const cursor: RunCursor = { stage: 'list' };
    await this.prisma.$transaction(async (tx) => {
      addDiff(
        s.stats.ledger.categories,
        await this.ledger.writeCategories(tx, s.scope, rows),
      );
      await this.commit(tx, s, { cursor });
    });
    return cursor;
  }

  private async stageList(s: Session): Promise<RunCursor> {
    await this.progress(s, { stage: 'list', done: 0, total: 0 });
    await this.checkStop(s);
    const stubs = await s.connector.listModels(s.ctx);
    const seen = new Set<string>();
    const codes: string[] = [];
    for (const stub of stubs) {
      if (seen.has(stub.code)) {
        s.stats.list_duplicates += 1;
        s.sink.issue({
          level: 'WARN',
          code: 'DUPLICATE_MODEL',
          ref: stub.code,
          message: 'The model code appears more than once in the model list.',
        });
        continue;
      }
      seen.add(stub.code);
      codes.push(stub.code);
    }
    s.stats.listed = codes.length;
    const picked =
      s.options.model_limit !== null
        ? codes.slice(0, s.options.model_limit)
        : codes;
    // Checked before the first details call: a run that cannot fit the call
    // cap fails now, not after hundreds of supplier calls.
    const plan = plannedCalls({
      models: picked.length,
      batch: s.config.detail_batch,
      outlet: s.options.outlet,
      langs: s.options.langs.length,
      stockSample: s.options.stock_sample,
    });
    const cap = this.tuning.maxCalls ?? MAX_CALLS_PER_RUN;
    const room = cap - CALL_RETRY_RESERVE - s.stats.calls.total;
    if (plan.calls > room) {
      throw new SupplierError(
        'SUPPLIER_BUDGET_EXCEEDED',
        `the run would need about ${plan.calls} more supplier calls (${plan.batches} batches x ${plan.passes} outlet pass(es) x ${plan.langs} language(s)); the cap is ${cap} per run. Use a model limit, one language, or outlet mode include / exclude.`,
      );
    }
    const cursor: RunCursor = { stage: 'details', batch_i: 0, codes: picked };
    if (Buffer.byteLength(JSON.stringify(cursor)) > CURSOR_MAX_BYTES) {
      throw new SupplierError(
        'SUPPLIER_TOO_LARGE',
        `the model list holds ${picked.length} codes: too many for one run`,
      );
    }
    await this.prisma.$transaction((tx) =>
      this.commit(tx, s, {
        cursor,
        progress: { stage: 'details', done: 0, total: picked.length },
      }),
    );
    return cursor;
  }

  private async stageDetails(
    s: Session,
    cursor: Extract<RunCursor, { stage: 'details' }>,
  ): Promise<RunCursor> {
    const { codes } = cursor;
    const size = Math.max(1, s.config.detail_batch);
    const batches = Math.ceil(codes.length / size);
    // Category ids of the tree this run read (works after a resume too).
    const tree = new Set(
      (
        await this.prisma.supplierCategoryMap.findMany({
          where: {
            connection_id: s.scope.connectionId,
            last_seen_run_id: s.scope.runId,
          },
          select: { supplier_cat_id: true },
        })
      ).map((c) => c.supplier_cat_id),
    );
    for (let i = cursor.batch_i; i < batches; i++) {
      const part = codes.slice(i * size, (i + 1) * size);
      const { models, variants } = await this.readBatch(s, part, tree);
      const done = Math.min(codes.length, (i + 1) * size);
      const next: RunCursor =
        i + 1 < batches
          ? { stage: 'details', batch_i: i + 1, codes }
          : { stage: 'stock', total: codes.length };
      // Ledger rows, issues, counters and the resume point commit together:
      // a crash repeats at most this batch and counts nothing twice.
      await this.prisma.$transaction(
        async (tx) => {
          addDiff(
            s.stats.ledger.models,
            await this.ledger.writeModels(tx, s.scope, models),
          );
          const written = await this.ledger.writeVariants(
            tx,
            s.scope,
            variants,
          );
          addDiff(s.stats.ledger.variants, written.diff);
          for (const sku of written.duplicates) {
            s.sink.issue({
              level: 'WARN',
              code: 'DUPLICATE_SKU',
              ref: sku,
              message:
                'The variant sku appears under more than one model; the first one is kept.',
            });
          }
          s.stats.detailed += models.length;
          s.stats.variants += variants.length - written.duplicates.length;
          await this.commit(tx, s, {
            cursor: next,
            progress: { stage: 'details', done, total: codes.length },
          });
        },
        { timeout: 60_000, maxWait: 15_000 },
      );
      await this.tuning.afterBatch?.(i);
    }
    return { stage: 'stock', total: codes.length };
  }

  /** Reads one batch in every pass and language and merges it per model. */
  private async readBatch(
    s: Session,
    codes: string[],
    tree: Set<string>,
  ): Promise<{ models: LedgerModel[]; variants: LedgerVariant[] }> {
    const { options } = s;
    const langs = options.langs;
    // Pass 0 leaves outlet items out, pass 1 includes them: what only pass 1
    // returns is an outlet item (no outlet marker field is known).
    const passes =
      options.outlet === 'compare'
        ? [false, true]
        : [options.outlet === 'include'];
    const models = new Map<string, MergedModel>();
    const variants = new Map<string, MergedVariant>();
    for (let p = 0; p < passes.length; p++) {
      const outlet =
        options.outlet === 'compare'
          ? p === 1
          : options.outlet === 'exclude'
            ? false
            : null;
      for (const lang of langs) {
        await this.checkStop(s);
        const batch = await s.connector.fetchModels(s.ctx, codes, lang, {
          includeOutlet: passes[p],
        });
        for (const m of batch.models) {
          const entry = models.get(m.code) ?? {
            first: m,
            text: {},
            categoryIds: new Set<string>(),
            outlet,
          };
          entry.text[lang] ??= m.text;
          models.set(m.code, entry);
        }
        for (const v of batch.variants) {
          const entry = variants.get(v.sku) ?? { first: v, text: {}, outlet };
          entry.text[lang] ??= v.text;
          variants.set(v.sku, entry);
        }
        for (const link of batch.categoryLinks) {
          models.get(link.modelCode)?.categoryIds.add(link.categoryId);
        }
      }
    }

    for (const code of codes) {
      if (models.has(code)) continue;
      s.stats.not_returned += 1;
      s.sink.issue({
        level: 'WARN',
        code: 'MODEL_NOT_RETURNED',
        ref: code,
        message:
          'The model is in the list but the details call did not return it.',
      });
    }

    const perModel = new Map<string, number>();
    const variantRows: LedgerVariant[] = [];
    for (const [sku, entry] of variants) {
      const v = entry.first;
      perModel.set(v.model_code, (perModel.get(v.model_code) ?? 0) + 1);
      if (v.price_state === 'zero') {
        s.sink.issue({
          level: 'INFO',
          code: 'ZERO_PRICE',
          ref: sku,
          message: 'The supplier price of the variant is zero.',
        });
      } else if (v.price_state !== 'ok') {
        s.sink.issue({
          level: 'WARN',
          code: 'PRICE_UNPARSED',
          ref: sku,
          message:
            v.price_state === 'empty'
              ? 'The variant has no supplier price.'
              : 'The supplier price of the variant could not be read as a number.',
        });
      }
      if (v.image_dropped) {
        s.stats.images_dropped += 1;
        s.sink.issue({
          level: 'WARN',
          code: 'IMAGE_HOST_UNKNOWN',
          ref: sku,
          message:
            'The variant image is not an https address on a supplier media host; it is left out.',
        });
      }
      const text: Record<string, unknown> = {};
      for (const lang of langs) {
        const t = entry.text[lang];
        if (t) {
          text[lang] = {
            title_src: t.title_src,
            color_src: t.color_src,
            size: t.size,
          };
        }
      }
      variantRows.push({
        model_code: v.model_code,
        supplier_sku: sku,
        color_code: v.color_code,
        size_code: v.size_code,
        ean: v.ean,
        cost_amount: v.price,
        cost_currency: s.connector.capabilities().priceCurrency,
        // Without the unknown `extra` fields and the outlet mark.
        source_hash: sourceHash({
          sku,
          model: v.model_code,
          color_code: v.color_code,
          size_code: v.size_code,
          ean: v.ean,
          price: v.price,
          text,
          color_hex: v.color_hex,
          color_hex2: v.color_hex2,
          image: v.image,
          weight: v.weight,
          box: v.box,
          shop_original: v.shop_original,
        }),
        raw: {
          text: entry.text,
          color_hex: v.color_hex,
          color_hex2: v.color_hex2,
          image: v.image,
          weight: v.weight,
          box: v.box,
          shop_original: v.shop_original,
          outlet: entry.outlet,
          price_state: v.price_state,
          extra: v.extra,
        },
      });
    }

    const modelRows: LedgerModel[] = [];
    for (const [code, entry] of models) {
      const m = entry.first;
      const base = entry.text[langs[0]];
      if (!base?.title_src) {
        s.sink.issue({
          level: 'WARN',
          code: 'EMPTY_TITLE',
          ref: code,
          message: 'The model has no title in the first source language.',
        });
      }
      if (m.images.length === 0) {
        s.sink.issue({
          level: 'INFO',
          code: 'MISSING_IMAGE',
          ref: code,
          message: 'The model has no image.',
        });
      }
      if (m.images_dropped > 0) {
        s.stats.images_dropped += m.images_dropped;
        s.sink.issue({
          level: 'WARN',
          code: 'IMAGE_HOST_UNKNOWN',
          ref: code,
          message: `${m.images_dropped} image address(es) of the model are not https on a supplier media host; they are left out.`,
        });
      }
      // A second language identical to the first: the API fell back.
      for (const lang of langs.slice(1)) {
        const other = entry.text[lang];
        if (
          base &&
          other &&
          (base.title_src !== null || base.description !== null) &&
          base.title_src === other.title_src &&
          base.description === other.description
        ) {
          s.stats.language_fallback_models += 1;
          s.sink.issue({
            level: 'INFO',
            code: 'LANG_FALLBACK',
            ref: code,
            message: `The text in ${lang} equals the text in ${langs[0]}: the supplier seems to have no translation.`,
          });
          break;
        }
      }
      const categoryIds = [...entry.categoryIds].sort();
      for (const id of categoryIds) {
        if (tree.has(id)) continue;
        s.sink.issue({
          level: 'WARN',
          code: 'CATEGORY_UNKNOWN',
          ref: `${code}:${id}`,
          message:
            'The model is linked to a category the category tree does not hold.',
        });
      }
      const text: Record<string, unknown> = {};
      for (const lang of langs) {
        const t = entry.text[lang];
        if (t) {
          text[lang] = {
            title_src: t.title_src,
            description: t.description,
            composition: t.composition,
            observations: t.observations,
          };
        }
      }
      modelRows.push({
        supplier_code: code,
        origin: m.origin,
        gender: m.gender,
        family: m.family,
        source_modified: m.last_modified,
        // Without LASTMODIFIED, the unknown `extra` fields and the outlet
        // mark; a model's hash does not include its variants.
        source_hash: sourceHash({
          code,
          origin: m.origin,
          gender: m.gender_src,
          family: m.family_src,
          text,
          images: m.images,
          measure_images: m.measure_images,
          category_ids: categoryIds,
        }),
        raw: {
          text: entry.text,
          gender_src: m.gender_src,
          family_src: m.family_src,
          images: m.images,
          measure_images: m.measure_images,
          category_ids: categoryIds,
          outlet: entry.outlet,
          extra: m.extra,
        },
        variant_count: perModel.get(code) ?? 0,
      });
    }
    return { models: modelRows, variants: variantRows };
  }

  /** One stock call for a sample of skus: a shape check, nothing is stored. */
  private async stageStock(
    s: Session,
    cursor: Extract<RunCursor, { stage: 'stock' }>,
  ): Promise<RunCursor> {
    const next: RunCursor = { stage: 'finalize', total: cursor.total };
    if (s.options.stock_sample) {
      const size = Math.min(
        STOCK_SAMPLE_SIZE,
        s.connector.capabilities().stockBatchSize,
      );
      const skus = (
        await this.prisma.supplierVariant.findMany({
          where: {
            connection_id: s.scope.connectionId,
            last_seen_run_id: s.scope.runId,
          },
          orderBy: { supplier_sku: 'asc' },
          take: size,
          select: { supplier_sku: true },
        })
      ).map((v) => v.supplier_sku);
      if (skus.length) {
        await this.progress(s, {
          stage: 'stock',
          done: cursor.total,
          total: cursor.total,
        });
        await this.checkStop(s);
        const stock = await s.connector.fetchStock(s.ctx, skus);
        const returned = skus.filter((sku) => stock.has(sku)).length;
        s.stats.stock_sample = { asked: skus.length, returned };
        if (returned < skus.length) {
          s.sink.issue({
            level: 'WARN',
            code: 'STOCK_NOT_RETURNED',
            message: `The stock call returned ${returned} of ${skus.length} sampled skus.`,
          });
        }
      }
    }
    await this.prisma.$transaction((tx) =>
      this.commit(tx, s, { cursor: next }),
    );
    return next;
  }

  // -- Run row ---------------------------------------------------------------

  /** Stops between supplier calls on a cancel request or a shutdown. */
  private async checkStop(s: Session): Promise<void> {
    const { signal, run } = s.input;
    if (signal.aborted) {
      throw new SupplierError('SUPPLIER_CANCELLED', 'the run was stopped', {
        shutdown: signal.reason === 'shutdown',
      });
    }
    const row = await this.prisma.supplierSyncRun.findUnique({
      where: { id: run.id },
      select: { cancel_requested_at: true, status: true, claimed_by: true },
    });
    if (!row || row.status !== 'RUNNING' || row.claimed_by !== s.input.owner) {
      throw new RunLostError();
    }
    if (row.cancel_requested_at !== null) {
      throw new SupplierError('SUPPLIER_CANCELLED', 'cancelled by the owner');
    }
  }

  private async progress(
    s: Session,
    progress: { stage: string; done: number; total: number },
  ): Promise<void> {
    const res = await this.prisma.supplierSyncRun.updateMany({
      where: {
        id: s.input.run.id,
        status: 'RUNNING',
        claimed_by: s.input.owner,
      },
      data: { progress, heartbeat_at: new Date() },
    });
    if (res.count !== 1) throw new RunLostError();
  }

  /**
   * Writes the pending issues, the counters and the resume point inside the
   * caller's transaction. Throws (and so rolls back) when the run is no
   * longer RUNNING under this runner.
   */
  private async commit(
    tx: Prisma.TransactionClient,
    s: Session,
    data: {
      cursor: RunCursor;
      progress?: { stage: string; done: number; total: number };
    },
  ): Promise<void> {
    await this.storeIssues(tx, s, s.sink.take());
    const res = await tx.supplierSyncRun.updateMany({
      where: {
        id: s.input.run.id,
        status: 'RUNNING',
        claimed_by: s.input.owner,
      },
      data: {
        cursor: data.cursor as unknown as Prisma.InputJsonValue,
        stats: s.stats as unknown as Prisma.InputJsonValue,
        issue_count: s.stats.issues.total,
        heartbeat_at: new Date(),
        ...(data.progress ? { progress: data.progress } : {}),
      },
    });
    if (res.count !== 1) throw new RunLostError();
  }

  /**
   * At most 500 issue rows per run, ERROR before WARN before INFO: when the
   * table is full, a more serious issue replaces a less serious row.
   * Everything is still counted.
   */
  private async storeIssues(
    tx: Prisma.TransactionClient,
    s: Session,
    issues: PendingIssue[],
  ): Promise<void> {
    if (!issues.length) return;
    const totals = s.stats.issues;
    for (const i of issues) {
      totals.total += 1;
      totals.by_level[i.level] = (totals.by_level[i.level] ?? 0) + 1;
      totals.by_code[i.code] = (totals.by_code[i.code] ?? 0) + 1;
    }
    const sorted = [...issues].sort(
      (a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level],
    );
    const toStore: PendingIssue[] = [];
    let free = Math.max(0, MAX_ISSUES_PER_RUN - totals.stored);
    for (const issue of sorted) {
      if (free > 0) {
        free -= 1;
        toStore.push(issue);
        continue;
      }
      // Full: make room by dropping one row of a lower level, if any.
      const lower = (['INFO', 'WARN'] as IssueLevel[]).filter(
        (l) => LEVEL_RANK[l] > LEVEL_RANK[issue.level],
      );
      let evicted = false;
      for (const level of lower) {
        const victim = await tx.supplierSyncIssue.findFirst({
          where: { run_id: s.scope.runId, level },
          select: { id: true },
        });
        if (!victim) continue;
        await tx.supplierSyncIssue.delete({ where: { id: victim.id } });
        totals.stored -= 1;
        evicted = true;
        break;
      }
      // Nothing less serious is stored: the same holds for the rest.
      if (!evicted) break;
      // Written at once so the next eviction sees a consistent table.
      await tx.supplierSyncIssue.create({
        data: {
          run_id: s.scope.runId,
          store_id: s.scope.storeId,
          ...issue,
        },
      });
      totals.stored += 1;
    }
    if (toStore.length) {
      await tx.supplierSyncIssue.createMany({
        data: toStore.map((issue) => ({
          run_id: s.scope.runId,
          store_id: s.scope.storeId,
          ...issue,
        })),
      });
      totals.stored += toStore.length;
    }
  }

  // -- Report ----------------------------------------------------------------

  /** Builds the report from the ledger rows this run wrote, page by page. */
  private async buildReport(
    s: Session,
    meta: ReportMeta,
  ): Promise<{ report: Record<string, unknown>; bytes: number }> {
    const builder = new ReportBuilder(meta, this.tuning.random);
    const where = {
      connection_id: s.scope.connectionId,
      last_seen_run_id: s.scope.runId,
    };
    // Variants first: the per-model figures need them.
    for (let after: string | undefined; ; ) {
      const rows = await this.prisma.supplierVariant.findMany({
        where,
        orderBy: { id: 'asc' },
        take: PAGE,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        select: {
          id: true,
          supplier_sku: true,
          model_code: true,
          ean: true,
          cost_amount: true,
          raw: true,
        },
      });
      for (const r of rows) {
        builder.addVariant({
          supplier_sku: r.supplier_sku,
          model_code: r.model_code,
          ean: r.ean,
          cost_amount: r.cost_amount === null ? null : r.cost_amount.toString(),
          raw: r.raw,
        });
      }
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1].id;
    }
    for (let after: string | undefined; ; ) {
      const rows = await this.prisma.supplierModel.findMany({
        where,
        orderBy: { id: 'asc' },
        take: PAGE,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
        select: {
          id: true,
          supplier_code: true,
          origin: true,
          gender: true,
          family: true,
          variant_count: true,
          raw: true,
        },
      });
      for (const r of rows) builder.addModel(r);
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1].id;
    }
    const categories = await this.prisma.supplierCategoryMap.findMany({
      where,
      select: { supplier_cat_id: true, parent_cat_id: true },
    });
    for (const c of categories) builder.addCategory(c);
    return builder.build(s.stats);
  }
}
