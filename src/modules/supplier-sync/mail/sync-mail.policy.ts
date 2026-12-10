import {
  MAIL_CAP_PER_CONNECTION_24H,
  MAIL_CODE_CHANGE_MIN_MS,
  MAIL_KIND_WINDOW_MS,
  MAIL_STREAK_DAYS,
  MAIL_STREAK_REPEAT_DAYS,
  type MailDecision,
  type MailPolicyInput,
  type SyncMailRecipient,
} from './sync-mail.types';

// When the failure mail of a schedule is sent
// (plans/namez-business/PHASE4-DESIGN.md, 7.1). Pure:
// (schedule row, outcome, now) -> send to whom | skip and why. The caller
// takes the send by a conditional update of the row before it sends, so two
// processes cannot both send.

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Slots carry a jitter and lose after a varying number of tries, so two
 * nightly losses can be a little under 24 h apart. The windows and streak
 * ages below allow this much, or the reminder of night 1 would slip to
 * night 2.
 */
export const MAIL_SLACK_MS = 2 * 60 * 60 * 1000;

/**
 * Age of the streak (days) at which its mail number `k` (0-based: the k-th
 * mail of the streak) is due: days 0, 1, 3, 7, then every 7 days.
 */
export function streakMailDueDays(k: number): number {
  if (k < MAIL_STREAK_DAYS.length) return MAIL_STREAK_DAYS[k];
  const last = MAIL_STREAK_DAYS[MAIL_STREAK_DAYS.length - 1];
  return last + MAIL_STREAK_REPEAT_DAYS * (k - MAIL_STREAK_DAYS.length + 1);
}

function recipients(ownerOn: boolean): SyncMailRecipient[] {
  // The admin's copy is always sent (plan 3.4); the owner may switch off
  // only the store's copy.
  return ownerOn ? ['owner', 'admin'] : ['admin'];
}

export function decideMail(input: MailPolicyInput): MailDecision {
  const { row, now } = input;
  if (!input.scheduled) return { send: false, reason: 'manual' };
  if (input.connection_mails_24h >= MAIL_CAP_PER_CONNECTION_24H) {
    return { send: false, reason: 'cap' };
  }
  const age = (at: Date | null) =>
    at === null ? Infinity : now.getTime() - at.getTime();

  if (input.event === 'rate_limited') {
    const since = age(
      row.last_rate_mail_at !== undefined
        ? row.last_rate_mail_at
        : row.last_mail_at,
    );
    // One per kind in the window: a slow supplier must not mail every night.
    if (since < MAIL_KIND_WINDOW_MS - MAIL_SLACK_MS)
      return { send: false, reason: 'window' };
    return { send: true, recipients: ['admin'], reason: 'rate_limited' };
  }

  if (input.event === 'recovered') {
    // The recorder says whether the streak was mailed; nothing else to ask.
    return {
      send: true,
      recipients: recipients(input.owner_mail_on),
      reason: 'recovered',
    };
  }

  // slot_lost: only failure mails open its window, never a rate-limit mail.
  const since = age(
    row.last_fail_mail_at !== undefined
      ? row.last_fail_mail_at
      : row.last_mail_at,
  );
  if (row.mail_count === 0) {
    if (since < MAIL_KIND_WINDOW_MS - MAIL_SLACK_MS)
      return { send: false, reason: 'window' };
    return {
      send: true,
      recipients: recipients(input.owner_mail_on),
      reason: 'first_lost_slot',
    };
  }
  const changed =
    input.error_code !== null &&
    row.last_mail_code !== null &&
    input.error_code !== row.last_mail_code;
  if (changed && since >= MAIL_CODE_CHANGE_MIN_MS) {
    return {
      send: true,
      recipients: recipients(input.owner_mail_on),
      reason: 'code_changed',
    };
  }
  if (since < MAIL_KIND_WINDOW_MS - MAIL_SLACK_MS)
    return { send: false, reason: 'window' };
  const ageDays =
    row.down_since === null
      ? 0
      : (now.getTime() - row.down_since.getTime() + MAIL_SLACK_MS) / DAY_MS;
  if (ageDays < streakMailDueDays(row.mail_count)) {
    return { send: false, reason: 'thinned' };
  }
  return {
    send: true,
    recipients: recipients(input.owner_mail_on),
    reason: 'streak_reminder',
  };
}
