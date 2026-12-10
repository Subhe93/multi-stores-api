import { Injectable, Logger, Optional } from '@nestjs/common';
import { MAIL_SEND_TIMEOUT_MS, SyncFailureMailer } from '../mail/sync-mail.types';
import {
  RUN_KIND_CATALOG,
  RUN_KIND_STOCK,
  RUN_MODE_APPLY,
  storedRunTrigger,
} from '../supplier-sync.constants';
import { decideOutcome, errorCodeOf } from './outcome';
import {
  SupplierOutcomeRecorder,
  isScheduleKind,
  readScheduleState,
  resolveCatalogSchedule,
  resolveStockSchedule,
  type FinishedRunView,
  type OutcomeRecord,
  type ScheduleKind,
} from './schedule.types';
import { SupplierScheduleStore } from './schedule.store';

/** Conditional writes retried after a concurrent change of the row. */
const PATCH_TRIES = 3;

const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;

/** stats.calls.rate_limited of a run (0 when absent). */
export function rateLimitedOf(stats: unknown): number {
  if (!stats || typeof stats !== 'object') return 0;
  const calls = (stats as Record<string, unknown>).calls;
  return calls && typeof calls === 'object'
    ? num((calls as Record<string, unknown>).rate_limited)
    : 0;
}

/** stats.listed and stats.ledger.variants.new of a catalogue run. */
function catalogFacts(stats: unknown): { listed: number; newVariants: number } {
  if (!stats || typeof stats !== 'object') return { listed: 0, newVariants: 0 };
  const o = stats as Record<string, unknown>;
  const ledger = (o.ledger ?? {}) as Record<string, unknown>;
  const variants = (ledger.variants ?? {}) as Record<string, unknown>;
  return { listed: num(o.listed), newVariants: num(variants.new) };
}

/**
 * Writes the outcome of a finished run to its schedule row (PHASE4-DESIGN
 * 5.4, 11.3, 12). Called by the runner after `finish` for every run; it
 * answers null for runs that concern no schedule (IMPORT, REPRICE, MEDIA,
 * a manual dry run).
 *
 *  - Scheduled CATALOG / STOCK run: the slot result (ok, retry, lost,
 *    closed), the streak, the throttle level, the success stamp.
 *  - Manual STOCK apply that succeeded: the success stamp only (the
 *    storefront's freshness), on a row created switched off if needed.
 *  - A successful CATALOG run that created variants pulls the STOCK slot
 *    forward to now, so new variants do not wait days for a number.
 *  - A rise of the throttle level mails the admin (section 11.3).
 */
@Injectable()
export class OutcomeRecorder extends SupplierOutcomeRecorder {
  private readonly logger = new Logger(OutcomeRecorder.name);

  constructor(
    private readonly store: SupplierScheduleStore,
    @Optional() private readonly mailer?: SyncFailureMailer,
  ) {
    super();
  }

  async record(run: FinishedRunView, now: Date): Promise<OutcomeRecord | null> {
    if (!isScheduleKind(run.kind)) return null;
    const kind: ScheduleKind = run.kind;
    const scheduled = storedRunTrigger(run.options) === 'schedule';
    const errorCode = errorCodeOf(run.error);

    if (!scheduled) {
      // Manual runs: only a successful STOCK apply moves the stamp. A manual
      // CATALOG run cannot be queued (the route refuses the kind).
      if (
        kind !== RUN_KIND_STOCK ||
        run.mode !== RUN_MODE_APPLY ||
        run.status !== 'SUCCEEDED'
      ) {
        return null;
      }
      await this.store.stampOk({
        connection_id: run.connection_id,
        store_id: run.store_id,
        kind,
        run_id: run.id,
        at: now,
      });
      const row = await this.store.findRow(run.connection_id, kind);
      return {
        kind,
        result: 'ok',
        outcome_class: null,
        error_code: null,
        fail_streak: row?.fail_streak ?? 0,
        down_since: row?.down_since ?? null,
        recovered_after_mail: false,
      };
    }

    for (let attempt = 0; attempt < PATCH_TRIES; attempt++) {
      const row = await this.store.findRow(run.connection_id, kind);
      if (!row) {
        // The schedule was removed while its run ran: keep the stamp only.
        if (run.status === 'SUCCEEDED' && run.mode === RUN_MODE_APPLY) {
          await this.store.stampOk({
            connection_id: run.connection_id,
            store_id: run.store_id,
            kind,
            run_id: run.id,
            at: now,
          });
        }
        return null;
      }
      const settings =
        kind === RUN_KIND_CATALOG
          ? resolveCatalogSchedule(row.settings)
          : resolveStockSchedule(row.settings);
      const decision = decideOutcome({
        row: {
          kind,
          slot_tries: row.slot_tries,
          fail_streak: row.fail_streak,
          down_since: row.down_since,
          mail_count: row.mail_count,
          throttle_level: row.throttle_level,
          due_at: row.due_at,
          state: readScheduleState(row.state),
        },
        status: run.status,
        error_code: errorCode,
        scheduled: true,
        rate_limited: rateLimitedOf(run.stats) > 0,
        timezone: settings.timezone,
        now,
      });
      const facts = kind === RUN_KIND_CATALOG ? catalogFacts(run.stats) : null;
      const state = { ...decision.patch.state };
      if (decision.result === 'ok' && facts && facts.listed > 0) {
        state.listed = facts.listed;
      }
      const ok = await this.store.applyPatch(
        row,
        { ...decision.patch, state },
        {
          last_run_id: run.id,
          ...(decision.patch.last_ok
            ? { last_ok_at: now, last_ok_run_id: run.id }
            : {}),
        },
      );
      if (!ok) continue;

      if (decision.result === 'ok' && facts && facts.newVariants > 0) {
        const stock = await this.store.findRow(run.connection_id, RUN_KIND_STOCK);
        if (stock?.enabled) await this.store.pullForward(stock.id, now);
      }
      if (decision.throttle_rose && this.mailer) {
        await this.mailRateLimited(run, kind, now);
      }
      return {
        kind,
        result: decision.result,
        outcome_class: decision.outcome_class,
        error_code: decision.result === 'ok' ? null : (decision.patch.last_error_code ?? errorCode),
        fail_streak: decision.patch.fail_streak ?? row.fail_streak,
        down_since:
          decision.patch.down_since !== undefined
            ? decision.patch.down_since
            : row.down_since,
        recovered_after_mail: decision.recovered_after_mail,
      };
    }
    this.logger.warn(`Run ${run.id}: the schedule row kept changing; outcome not recorded`);
    return null;
  }

  private async mailRateLimited(
    run: FinishedRunView,
    kind: ScheduleKind,
    now: Date,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.mailer!.afterOutcome({
          connection_id: run.connection_id,
          store_id: run.store_id,
          kind,
          run_id: run.id,
          event: 'rate_limited',
          error_code: 'SUPPLIER_RATE_LIMITED',
          scheduled: true,
          now,
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, MAIL_SEND_TIMEOUT_MS);
        }),
      ]);
    } catch (e) {
      this.logger.warn(
        `Run ${run.id}: rate-limit mail not sent (${e instanceof Error ? e.name : 'Error'})`,
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
