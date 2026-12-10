import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  RUN_KIND_CATALOG,
  RUN_KIND_STOCK,
  resolveFailureMail,
} from '../supplier-sync.constants';
import { mergeState } from '../schedule/outcome';
import {
  readScheduleState,
  resolveCatalogSchedule,
  resolveStockSchedule,
  type ScheduleKind,
} from '../schedule/schedule.types';
import { decideMail } from './sync-mail.policy';
import { mailLocaleOf, safeCode } from './sync-mail.templates';
import {
  MAIL_KIND_WINDOW_MS,
  SyncFailureMailer,
  SyncMailPort,
  type SyncMailContent,
  type SyncMailEvent,
  type SyncMailRecipient,
  type SyncMailSendResult,
} from './sync-mail.types';

const DEFAULT_DASHBOARD_URL = 'http://localhost:3002';
const HOUR_MS = 60 * 60 * 1000;
/** Send times kept in the row's state for the per-connection cap. */
const MAIL_STAMPS_MAX = 10;

/** `state.mails` of a schedule row: ISO times of the mails it sent. */
export function mailStampsOf(state: unknown): Date[] {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return [];
  const raw = (state as Record<string, unknown>).mails;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string')
    .map((v) => new Date(v))
    .filter((d) => Number.isFinite(d.getTime()));
}

/**
 * The separate failure and rate-limit mail stamps of a schedule row
 * (`state.fail_mail_at`, `state.rate_mail_at`). A row that holds neither
 * was written before they existed: both stay undefined and the policy
 * falls back to `last_mail_at`. Once one exists, a missing other one is null.
 */
export function mailKindStampsOf(state: unknown): {
  last_fail_mail_at?: Date | null;
  last_rate_mail_at?: Date | null;
} {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
  const s = state as Record<string, unknown>;
  if (!('fail_mail_at' in s) && !('rate_mail_at' in s)) return {};
  const read = (v: unknown): Date | null => {
    if (typeof v !== 'string') return null;
    const d = new Date(v);
    return Number.isFinite(d.getTime()) ? d : null;
  };
  return {
    last_fail_mail_at: read(s.fail_mail_at),
    last_rate_mail_at: read(s.rate_mail_at),
  };
}

/** Mails of a connection in the 24 h before `now`, over all its rows. */
export function connectionMails24h(states: unknown[], now: Date): number {
  const from = now.getTime() - MAIL_KIND_WINDOW_MS;
  let n = 0;
  for (const s of states) {
    for (const d of mailStampsOf(s)) if (d.getTime() > from) n += 1;
  }
  return n;
}

/** Issue counts of a run's stats: by level, and the five most frequent codes. */
export function issueCountsOf(stats: unknown): {
  by_level: Record<string, number>;
  top: Array<{ code: string; count: number }>;
} {
  const out = {
    by_level: {} as Record<string, number>,
    top: [] as Array<{ code: string; count: number }>,
  };
  if (!stats || typeof stats !== 'object') return out;
  const issues = (stats as Record<string, unknown>).issues;
  if (!issues || typeof issues !== 'object') return out;
  const o = issues as Record<string, unknown>;
  const count = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  if (o.by_level && typeof o.by_level === 'object') {
    for (const level of ['ERROR', 'WARN', 'INFO']) {
      const n = count((o.by_level as Record<string, unknown>)[level]);
      if (n > 0) out.by_level[level] = n;
    }
  }
  if (o.by_code && typeof o.by_code === 'object') {
    out.top = Object.entries(o.by_code as Record<string, unknown>)
      .map(([code, n]) => ({ code: safeCode(code), count: count(n) }))
      .filter(
        (x): x is { code: string; count: number } =>
          x.code !== null && x.count > 0,
      )
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
      .slice(0, 5);
  }
  return out;
}

/**
 * The failure mail of the schedules (PHASE4-DESIGN 7): decides with the
 * pure policy, takes the send by a conditional update of the schedule row
 * (two processes cannot both send), resolves the recipients and hands each
 * delivery to the mail port (the platform sender only). Never throws: a
 * failure is logged by class name and answered 'failed'; the run is never
 * changed by it.
 */
@Injectable()
export class SyncMailService extends SyncFailureMailer {
  private readonly logger = new Logger(SyncMailService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly port: SyncMailPort,
    @Optional() private readonly config?: ConfigService,
  ) {
    super();
  }

  async afterOutcome(input: {
    connection_id: string;
    store_id: string;
    kind: ScheduleKind;
    run_id: string;
    event: SyncMailEvent;
    error_code: string | null;
    scheduled: boolean;
    now: Date;
  }): Promise<SyncMailSendResult> {
    try {
      return await this.handle(input);
    } catch (e) {
      this.logger.warn(
        `Failure mail of connection ${input.connection_id} not sent (${e instanceof Error ? e.name : 'Error'})`,
      );
      return 'failed';
    }
  }

  private async handle(input: {
    connection_id: string;
    store_id: string;
    kind: ScheduleKind;
    run_id: string;
    event: SyncMailEvent;
    error_code: string | null;
    scheduled: boolean;
    now: Date;
  }): Promise<SyncMailSendResult> {
    const { now } = input;
    const rows = await this.prisma.supplierSyncSchedule.findMany({
      where: { connection_id: input.connection_id },
    });
    const row = rows.find((r) => r.kind === input.kind);
    if (!row) return 'skipped';
    const connection = await this.prisma.supplierConnection.findUnique({
      where: { id: input.connection_id },
      select: { config: true },
    });
    if (!connection) return 'skipped';
    const code = safeCode(input.error_code);
    const decision = decideMail({
      row: {
        kind: input.kind,
        fail_streak: row.fail_streak,
        down_since: row.down_since,
        mail_count: row.mail_count,
        last_mail_at: row.last_mail_at,
        last_mail_code: row.last_mail_code,
        ...mailKindStampsOf(row.state),
      },
      event: input.event,
      error_code: code,
      scheduled: input.scheduled,
      connection_mails_24h: connectionMails24h(
        rows.map((r) => r.state),
        now,
      ),
      owner_mail_on: resolveFailureMail(connection.config),
      now,
    });
    if (!decision.send) return 'skipped';

    // Take the send: only the process that moves last_mail_at sends.
    const stamps = mailStampsOf(row.state)
      .filter((d) => d.getTime() > now.getTime() - MAIL_KIND_WINDOW_MS)
      .map((d) => d.toISOString());
    stamps.push(now.toISOString());
    const taken = await this.prisma.supplierSyncSchedule.updateMany({
      where: { id: row.id, last_mail_at: row.last_mail_at },
      data: {
        last_mail_at: now,
        ...(input.event === 'slot_lost'
          ? { mail_count: row.mail_count + 1, last_mail_code: code }
          : {}),
        state: mergeState(row.state, {
          mails: stamps.slice(-MAIL_STAMPS_MAX),
          [input.event === 'rate_limited' ? 'rate_mail_at' : 'fail_mail_at']:
            now.toISOString(),
        }) as Prisma.InputJsonValue,
      },
    });
    if (taken.count !== 1) return 'skipped';

    const content = await this.content(input, row, rows, code);
    if (!content) return 'skipped';
    let sent = 0;
    let failed = 0;
    for (const recipient of decision.recipients) {
      const to = await this.recipientsOf(recipient, input.store_id);
      if (!to.length) continue;
      const result = await this.port.send({
        connection_id: input.connection_id,
        store_id: input.store_id,
        recipient,
        to,
        content,
      });
      if (result === 'sent') sent += 1;
      else if (result === 'failed') failed += 1;
    }
    if (sent > 0) return 'sent';
    return failed > 0 ? 'failed' : 'skipped';
  }

  /** Codes, counts and dates only (sync-mail.types.ts, SyncMailContent). */
  private async content(
    input: {
      kind: ScheduleKind;
      run_id: string;
      event: SyncMailEvent;
      store_id: string;
    },
    row: {
      settings: unknown;
      state: unknown;
      slot_tries: number;
      last_queued_at: Date | null;
      due_at: Date | null;
    },
    rows: Array<{ kind: string; settings: unknown; last_ok_at: Date | null }>,
    code: string | null,
  ): Promise<SyncMailContent | null> {
    const store = await this.prisma.store.findUnique({
      where: { id: input.store_id },
      select: {
        name: true,
        language_config: { select: { primary_locale: true } },
      },
    });
    if (!store) return null;
    const settings =
      input.kind === RUN_KIND_CATALOG
        ? resolveCatalogSchedule(row.settings)
        : resolveStockSchedule(row.settings);
    const run = input.run_id
      ? await this.prisma.supplierSyncRun.findUnique({
          where: { id: input.run_id },
          select: { stats: true },
        })
      : null;
    const issues = issueCountsOf(run?.stats);
    const state = readScheduleState(row.state) as Record<string, unknown>;
    const tries =
      typeof state.last_lost_tries === 'number' && state.last_lost_tries > 0
        ? state.last_lost_tries
        : Math.max(1, row.slot_tries);
    const stockRow = rows.find((r) => r.kind === RUN_KIND_STOCK);
    const stockLast = stockRow?.last_ok_at ?? null;
    const staleH = stockRow
      ? resolveStockSchedule(stockRow.settings).stale_after_h
      : null;
    const base = (
      this.config?.get<string>('DASHBOARD_URL') || DEFAULT_DASHBOARD_URL
    ).replace(/\/+$/, '');
    return {
      event: input.event,
      kind: input.kind,
      locale: mailLocaleOf(store.language_config?.primary_locale),
      store_name: store.name,
      slot_at: (row.last_queued_at ?? null)?.toISOString() ?? null,
      timezone: settings.timezone,
      tries,
      error_code: code,
      issues_by_level: issues.by_level,
      top_issue_codes: issues.top,
      next_slot_at: row.due_at ? row.due_at.toISOString() : null,
      stock_last_ok_at:
        input.kind === RUN_KIND_STOCK && stockLast
          ? stockLast.toISOString()
          : null,
      stock_ask_us_from:
        input.kind === RUN_KIND_STOCK && stockLast && staleH !== null
          ? new Date(stockLast.getTime() + staleH * HOUR_MS).toISOString()
          : null,
      dashboard_url: `${base}/creator/supplier-sync${
        input.run_id ? `?run=${encodeURIComponent(input.run_id)}` : ''
      }`,
    };
  }

  /**
   * Owner: the store's notification address, else the owner's account
   * address (the rule of the quote mails). Admin: PlatformConfig's support
   * address, else every active admin (the rule of MailService.adminRecipients).
   */
  private async recipientsOf(
    recipient: SyncMailRecipient,
    storeId: string,
  ): Promise<string[]> {
    if (recipient === 'owner') {
      const store = await this.prisma.store.findUnique({
        where: { id: storeId },
        select: {
          notification_email: true,
          creator: { select: { user: { select: { email: true } } } },
        },
      });
      const to =
        store?.notification_email?.trim() ||
        store?.creator?.user?.email ||
        null;
      return to ? [to] : [];
    }
    const cfg = await this.prisma.platformConfig.findFirst({
      select: { support_email: true },
    });
    const support = cfg?.support_email?.trim();
    if (support) return [support];
    const admins = await this.prisma.user.findMany({
      where: { role: UserRole.ADMIN, status: 'ACTIVE', store_id: null },
      select: { email: true },
    });
    return [...new Set(admins.map((a) => a.email))];
  }
}
