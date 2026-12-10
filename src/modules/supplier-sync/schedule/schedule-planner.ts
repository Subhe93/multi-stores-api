import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { ConnectorCapabilities } from '../connectors/supplier-connector';
import { SyncFailureMailer } from '../mail/sync-mail.types';
import {
  DEFAULT_WRITE_PAUSE_MS,
  RUN_ERROR_ON_HOLD,
  RUN_KIND_CATALOG,
  catalogApplyOptions,
  type ConnectionConfig,
  type QueuedSettings,
} from '../supplier-sync.constants';
import type { StockQueuedSettings } from '../stock/stock.types';
import { resolveConfig } from '../supplier-sync.views';
import { resolveTextSettings, toTextQueued } from '../translate/translate.types';
import { loadDailyCalls, plannedScheduledCalls } from '../budget/daily-calls';
import {
  catalogTryAllowed,
  isLateCatalogSlot,
  nextDue,
  stockMinIntervalH,
} from './next-due';
import { decideOutcome, errorCodeOf } from './outcome';
import {
  DAILY_BUDGET_RETRY_MS,
  RUN_ACTIVE_MAX_WAITS,
  RUN_ACTIVE_WAIT_MS,
  SCHEDULE_SAFETY_CAP,
  SupplierSchedulePlanner,
  readScheduleState,
  resolveCatalogSchedule,
  resolveStockSchedule,
  type CatalogScheduleSettings,
  type PlannerTickResult,
  type ScheduleKind,
  type ScheduleRow,
  type StockScheduleSettings,
} from './schedule.types';
import { SupplierScheduleStore, type PlannerConnection } from './schedule.store';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Options of a scheduled run row, before `queued`. */
export interface ScheduledRunOptions {
  options: Record<string, unknown>;
  /** Calls the run plans to make (daily budget). */
  planned: number;
}

/**
 * The options a scheduled run is queued with (PHASE4-DESIGN 5.3, 6). Pure.
 * CATALOG: the phase 2 apply with the fixed options of `catalogApplyOptions`
 * and the settings snapshot an apply executes from. STOCK: the snapshot of
 * the stock run. Both carry `trigger: 'schedule'` and the throttle level
 * (a scheduled run pauses longer between calls when it is above zero).
 */
export function scheduledRunOptions(input: {
  kind: ScheduleKind;
  settings: CatalogScheduleSettings | StockScheduleSettings;
  config: ConnectionConfig;
  rawConfig: unknown;
  caps: ConnectorCapabilities;
  throttle_level: number;
}): ScheduledRunOptions {
  const { config, caps } = input;
  const common = {
    trigger: 'schedule' as const,
    throttle_level: Math.max(0, Math.min(3, Math.floor(input.throttle_level))),
  };
  if (input.kind === RUN_KIND_CATALOG) {
    const s = input.settings as CatalogScheduleSettings;
    const text = toTextQueued(
      resolveTextSettings(input.rawConfig),
      config.source_langs,
    );
    const queued: QueuedSettings = {
      environment: config.environment,
      brand: config.brand,
      price_base: config.price_base,
      price_tier: config.price_tier,
      include_outlet: config.include_outlet,
      source_langs: config.source_langs,
      platform_category_id: config.platform_category_id ?? null,
      write_pause_ms: config.write_pause_ms ?? DEFAULT_WRITE_PAUSE_MS,
      shapes_source: caps.shapesSource,
      ledger_run_id: null,
      dry_run_id: null,
      ...(text ? { translation: text } : {}),
    };
    return {
      options: {
        ...common,
        outlet: config.include_outlet ? 'include' : 'exclude',
        langs: config.source_langs,
        model_limit: null,
        stock_check: false,
        ...catalogApplyOptions(s.publish),
        queued,
      },
      planned: plannedScheduledCalls(RUN_KIND_CATALOG, {
        langs: config.source_langs.length,
        warehouses: 0,
      }),
    };
  }
  const s = input.settings as StockScheduleSettings;
  const queued: StockQueuedSettings = {
    environment: config.environment,
    brand: config.brand,
    warehouses: config.warehouses,
    stock_absent_means: caps.stockAbsentMeans,
    stale_after_h: s.stale_after_h,
    write_pause_ms: config.write_pause_ms ?? DEFAULT_WRITE_PAUSE_MS,
    shapes_source: caps.shapesSource,
    dry_run_id: null,
  };
  return {
    options: { ...common, accept_guard: false, queued },
    planned: plannedScheduledCalls(input.kind, {
      langs: 1,
      warehouses: config.warehouses.length,
    }),
  };
}

/**
 * Queues due scheduled runs (PHASE4-DESIGN 5.3). Called by the runner loop
 * before the claim, at most once a minute; never by the API program. One
 * indexed read when nothing is due. No supplier call is ever made here.
 *
 * Per due row, in order: the connection (missing, not ACTIVE, on hold, not
 * a write environment: the slot moves on without a run); the late-catalogue
 * rule; the safety cap; the daily call budget; the conditional take of the
 * slot; the run row (a refusal of the one-active-run index waits 15
 * minutes, at most four times).
 */
@Injectable()
export class SchedulePlanner extends SupplierSchedulePlanner {
  private readonly logger = new Logger(SchedulePlanner.name);

  constructor(
    private readonly store: SupplierScheduleStore,
    private readonly connectors: ConnectorRegistry,
    @Optional() private readonly mailer?: SyncFailureMailer,
  ) {
    super();
  }

  async tick(now: Date, signal: AbortSignal): Promise<PlannerTickResult> {
    const result: PlannerTickResult = { due: 0, queued: 0, skipped: {} };
    const skip = (code: string) => {
      result.skipped[code] = (result.skipped[code] ?? 0) + 1;
    };
    const rows = await this.store.findDue(now);
    result.due = rows.length;
    for (const row of rows) {
      if (signal.aborted) break;
      try {
        const done = await this.planRow(row, now);
        if (done === 'queued') result.queued += 1;
        else if (done) skip(done);
      } catch (e) {
        // One bad row must not stop the others; the class name only.
        skip('ERROR');
        this.logger.warn(
          `Schedule ${row.id}: planning failed (${e instanceof Error ? e.name : 'Error'})`,
        );
      }
    }
    return result;
  }

  private settingsOf(row: ScheduleRow): CatalogScheduleSettings | StockScheduleSettings {
    return row.kind === RUN_KIND_CATALOG
      ? resolveCatalogSchedule(row.settings)
      : resolveStockSchedule(row.settings);
  }

  /** The next regular slot after a taken (or lost) one. */
  private nextRegular(
    row: ScheduleRow,
    settings: CatalogScheduleSettings | StockScheduleSettings,
    now: Date,
  ): Date {
    const state = readScheduleState(row.state) as Record<string, unknown>;
    // A retry was pending: the regular slot it replaced comes next.
    const stored =
      row.slot_tries > 0 && typeof state.next_regular_at === 'string'
        ? new Date(state.next_regular_at)
        : null;
    if (stored && Number.isFinite(stored.getTime()) && stored > now) return stored;
    return nextDue({
      kind: row.kind as ScheduleKind,
      settings,
      connectionId: row.connection_id,
      after: now,
      lastSlot: row.kind === RUN_KIND_CATALOG ? null : row.due_at,
      minIntervalH: row.kind === RUN_KIND_CATALOG ? 0 : stockMinIntervalH(row),
    });
  }

  /** Returns 'queued', a skip code, or null (another runner took the row). */
  private async planRow(row: ScheduleRow, now: Date): Promise<string | null> {
    const kind = row.kind as ScheduleKind;
    const settings = this.settingsOf(row);
    const next = this.nextRegular(row, settings, now);

    const connection = await this.store.connection(row.connection_id);
    if (!connection) return null;
    const connector = this.connectors.find(connection.connector_key);
    if (!connector) {
      return this.loseSlot(row, connection, next, now, 'SUPPLIER_CONNECTOR_UNKNOWN');
    }
    const caps = connector.capabilities();
    const config = resolveConfig(connection.config, caps);

    if (connection.hold_at) {
      return this.loseSlot(row, connection, next, now, RUN_ERROR_ON_HOLD);
    }
    if (connection.status !== 'ACTIVE') {
      // A refused login is never repeated by a timer: no supplier call until
      // the owner reconnects.
      return this.loseSlot(row, connection, next, now, 'SUPPLIER_NOT_VERIFIED');
    }
    if (!caps.writeEnvironments.includes(config.environment)) {
      return this.loseSlot(row, connection, next, now, 'SUPPLIER_ENV_DEVELOPMENT');
    }

    if (kind === RUN_KIND_CATALOG && row.due_at) {
      const tz = settings.timezone;
      if (row.slot_tries === 0 && isLateCatalogSlot(row.due_at, now)) {
        // A nightly import must not start in the afternoon: skipped, no mail.
        const moved = await this.store.moveSlot(row, { due_at: next });
        return moved ? 'CATALOG_SLOT_SKIPPED' : null;
      }
      if (row.slot_tries > 0 && !catalogTryAllowed(now, tz)) {
        return this.loseSlot(
          row,
          connection,
          next,
          now,
          errorCodeOf(row.last_error_code) ?? 'SUPPLIER_UNAVAILABLE',
        );
      }
    }

    const since = new Date(now.getTime() - DAY_MS);
    const made = await this.store.countScheduledRuns(row.connection_id, kind, since);
    if (made >= SCHEDULE_SAFETY_CAP[kind]) {
      return this.loseSlot(row, connection, next, now, 'SUPPLIER_SCHEDULE_CAP');
    }

    const built = scheduledRunOptions({
      kind,
      settings,
      config,
      rawConfig: connection.config,
      caps,
      throttle_level: row.throttle_level,
    });
    const budget = await this.store.dailyCalls(connection, now, built.planned);
    if (!budget.allowed) {
      const moved = await this.store.moveSlot(row, {
        due_at: new Date(now.getTime() + DAILY_BUDGET_RETRY_MS),
      });
      return moved ? 'SUPPLIER_DAILY_BUDGET' : null;
    }

    const state = readScheduleState(row.state) as Record<string, unknown>;
    const taken = await this.store.moveSlot(row, {
      due_at: next,
      last_queued_at: now,
      slot_tries: row.slot_tries + 1,
    });
    if (!taken) return null;
    const created = await this.store.createRun({
      connection_id: row.connection_id,
      store_id: row.store_id,
      kind,
      options: built.options,
    });
    if ('active' in created) {
      const waits = (typeof state.active_waits === 'number' ? state.active_waits : 0) + 1;
      const fresh = await this.store.findRow(row.connection_id, kind);
      if (!fresh) return null;
      if (waits < RUN_ACTIVE_MAX_WAITS) {
        // Give the try back and wait 15 minutes; the regular slot is kept.
        await this.store.applyPatch(
          fresh,
          {
            slot_tries: row.slot_tries,
            due_at: new Date(now.getTime() + RUN_ACTIVE_WAIT_MS),
            state: { active_waits: waits, next_regular_at: next.toISOString() },
          },
          { last_queued_at: row.last_queued_at },
        );
        return 'SUPPLIER_RUN_ACTIVE';
      }
      return this.loseSlot(
        { ...fresh, slot_tries: row.slot_tries + 1 },
        connection,
        next,
        now,
        'SUPPLIER_RUN_ACTIVE',
        true,
      );
    }
    const fresh = await this.store.findRow(row.connection_id, kind);
    if (fresh) {
      await this.store.applyPatch(
        fresh,
        { state: { active_waits: undefined, next_regular_at: undefined } },
        { last_run_id: created.id },
      );
    }
    this.logger.log(`Scheduled ${kind} run ${created.id} queued`);
    return 'queued';
  }

  /**
   * Ends a slot without a run (or after the active-run waits): the outcome
   * is recorded as if a run had failed with `code`, the slot moves to the
   * next regular one, and a lost slot may mail.
   */
  private async loseSlot(
    row: ScheduleRow,
    connection: PlannerConnection,
    next: Date,
    now: Date,
    code: string,
    taken = false,
  ): Promise<string | null> {
    const kind = row.kind as ScheduleKind;
    const settings = this.settingsOf(row);
    const decision = decideOutcome({
      row: {
        kind,
        slot_tries: row.slot_tries,
        fail_streak: row.fail_streak,
        down_since: row.down_since,
        mail_count: row.mail_count,
        throttle_level: row.throttle_level,
        // No retry: the next regular slot is the only one left.
        due_at: now,
        state: readScheduleState(row.state),
      },
      status: 'FAILED',
      error_code: code,
      scheduled: true,
      rate_limited: false,
      timezone: settings.timezone,
      now,
    });
    const patch = {
      ...decision.patch,
      due_at: next,
      // A slot that made no try is not a try.
      slot_tries: 0,
      state: {
        ...decision.patch.state,
        active_waits: undefined,
        next_regular_at: undefined,
        last_lost_tries: row.slot_tries,
      },
    };
    const ok = taken
      ? await this.store.applyPatch(row, patch)
      : await this.store.moveSlotWithPatch(row, patch);
    if (!ok) return null;
    if (decision.result === 'lost' && this.mailer) {
      try {
        await this.mailer.afterOutcome({
          connection_id: connection.id,
          store_id: connection.store_id,
          kind,
          run_id: '',
          event: 'slot_lost',
          error_code: code,
          scheduled: true,
          now,
        });
      } catch (e) {
        this.logger.warn(
          `Schedule ${row.id}: failure mail not sent (${e instanceof Error ? e.name : 'Error'})`,
        );
      }
    }
    return code;
  }
}
