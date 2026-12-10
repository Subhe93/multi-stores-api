import type { ScheduleKind } from '../schedule/schedule.types';

// Contracts of the failure mail of the schedules
// (plans/namez-business/PHASE4-DESIGN.md, section 7). Sent by the runner
// only, through the platform sender only (`platformSenderOnly: true`), about
// a LOST SLOT, never about one failed try.
//
// Never in a mail (asserted by a spec over the templates with a poisoned
// input): the login name or its hint, a token, a password, the supplier's
// host or any address of it, an issue message or supplier_ref, supplier
// free text, a model name, any amount, a stock quantity, the run's report
// or stats.

/** Store locales the mail is written in; anything else gets 'en'. The admin copy is always 'en'. */
export const SYNC_MAIL_LOCALES = ['sv', 'en', 'ar', 'tr', 'de', 'fr'] as const;
export type SyncMailLocale = (typeof SYNC_MAIL_LOCALES)[number];

export const SYNC_MAIL_EVENTS = [
  // All tries of a scheduled slot failed.
  'slot_lost',
  // A run succeeded after a streak for which at least one mail was sent.
  'recovered',
  // The throttle level rose (admin only).
  'rate_limited',
] as const;
export type SyncMailEvent = (typeof SYNC_MAIL_EVENTS)[number];

export const SYNC_MAIL_RECIPIENTS = ['owner', 'admin'] as const;
export type SyncMailRecipient = (typeof SYNC_MAIL_RECIPIENTS)[number];

// -- Throttle (section 7.1) ----------------------------------------------------

/** At most one mail per kind in this window ... */
export const MAIL_KIND_WINDOW_MS = 24 * 60 * 60 * 1000;
/** ... except for a new error code, which still waits at least this long. */
export const MAIL_CODE_CHANGE_MIN_MS = 6 * 60 * 60 * 1000;
/** Hard cap over all kinds of one connection in 24 h. */
export const MAIL_CAP_PER_CONNECTION_24H = 3;
/** A streak mails when it is this many days old (after the first lost slot) ... */
export const MAIL_STREAK_DAYS = [0, 1, 3, 7] as const;
/** ... and then every this many days. */
export const MAIL_STREAK_REPEAT_DAYS = 7;
/** The runner awaits a send at most this long; a failure never changes the run. */
export const MAIL_SEND_TIMEOUT_MS = 30_000;

/** The schedule row fields the policy reads. */
export interface MailPolicyRow {
  kind: ScheduleKind;
  fail_streak: number;
  down_since: Date | null;
  mail_count: number;
  last_mail_at: Date | null;
  last_mail_code: string | null;
  /**
   * Time of the last failure mail (slot lost, reminder, recovered) and of
   * the last rate-limit mail, kept apart so an admin-only rate-limit mail
   * never opens the window of the first-lost-slot mail. Undefined on rows
   * written before the stamps existed: `last_mail_at` stands for both.
   */
  last_fail_mail_at?: Date | null;
  last_rate_mail_at?: Date | null;
}

export interface MailPolicyInput {
  row: MailPolicyRow;
  event: SyncMailEvent;
  /** Code of the lost slot (null for 'recovered'). */
  error_code: string | null;
  /** The run was scheduled; manual runs never mail. */
  scheduled: boolean;
  /** Mails sent for this connection in the last 24 h, all kinds. */
  connection_mails_24h: number;
  /** SupplierConnection.config.failure_mail (the owner's copy only). */
  owner_mail_on: boolean;
  now: Date;
}

export type MailDecision =
  | { send: true; recipients: SyncMailRecipient[]; reason: string }
  | { send: false; reason: string };

/**
 * What the templates get: codes, counts and dates only. Built by the mail
 * service from the run row and the schedule row; every string is escaped
 * by the template.
 */
export interface SyncMailContent {
  event: SyncMailEvent;
  kind: ScheduleKind;
  locale: SyncMailLocale;
  store_name: string;
  /** ISO time of the lost slot (local formatting is the template's). */
  slot_at: string | null;
  timezone: string;
  tries: number;
  /** The run's error CODE only; never its text. */
  error_code: string | null;
  issues_by_level: Record<string, number>;
  /** The five most frequent issue codes with their counts. */
  top_issue_codes: Array<{ code: string; count: number }>;
  next_slot_at: string | null;
  /** STOCK: date of the last good read, and from when the grid says "ask us". */
  stock_last_ok_at: string | null;
  stock_ask_us_from: string | null;
  /** `<DASHBOARD_URL>/creator/supplier-sync?run=<run id>`. */
  dashboard_url: string | null;
}

export interface SyncMailMessage {
  subject: string;
  html: string;
  text: string;
}

/** One send of the failure mail: the content and where it goes. */
export interface SyncMailDelivery {
  connection_id: string;
  store_id: string;
  recipient: SyncMailRecipient;
  /** Resolved by the mail service (store notification_email, owner, admins). */
  to: string[];
  content: SyncMailContent;
}

export type SyncMailSendResult = 'sent' | 'skipped' | 'failed';

/**
 * The runner's mail seam. The implementation builds the platform's
 * MailService by hand (mail/runner-mail.ts) and always sends with
 * `platformSenderOnly: true`; a fake counts sends in specs.
 */
export abstract class SyncMailPort {
  abstract send(delivery: SyncMailDelivery): Promise<SyncMailSendResult>;
}

/**
 * Decides and sends the mail of one recorded outcome (policy, conditional
 * take of the send on the schedule row, recipients, templates). Called by
 * the runner loop after the outcome recorder; never throws.
 */
export abstract class SyncFailureMailer {
  abstract afterOutcome(input: {
    connection_id: string;
    store_id: string;
    kind: ScheduleKind;
    run_id: string;
    event: SyncMailEvent;
    error_code: string | null;
    scheduled: boolean;
    now: Date;
  }): Promise<SyncMailSendResult>;
}
