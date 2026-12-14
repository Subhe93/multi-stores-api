// M187 (plans/order-page-shipping/PLAN.md, Namez manager request #11): the
// internal staff note of an order, shown big at the top of the dashboard
// order page (e.g. "Weight 5 kg, 150 g"). Pure helpers; the data access
// lives in OrdersService.updateInternalNote.
//
// The note is STAFF ONLY: the creator owning the store and admins. It is
// never part of a buyer / guest / provider response, an email, an invoice or
// a payment provider payload. PrismaService omits the three columns from
// every read by default (PRISMA_GLOBAL_OMIT); staff reads opt in with
// ORDER_INTERNAL_NOTE_OPT_IN and every other view strips them again
// (withoutInternalNote) as a second line of defence.

/** Maximum length of the stored (trimmed) note. */
export const INTERNAL_NOTE_MAX = 2000;

/** Timeline status of a note change (the note text is never copied). */
export const INTERNAL_NOTE_TIMELINE_STATUS = 'INTERNAL_NOTE';
export const INTERNAL_NOTE_UPDATED = 'Internal note updated';
export const INTERNAL_NOTE_CLEARED = 'Internal note cleared';

/** The three columns of the note. */
export const INTERNAL_NOTE_KEYS = [
  'internal_note',
  'internal_note_updated_at',
  'internal_note_updated_by',
] as const;

/** `omit` of a staff order read: brings the globally omitted columns back. */
export const ORDER_INTERNAL_NOTE_OPT_IN = {
  internal_note: false,
  internal_note_updated_at: false,
  internal_note_updated_by: false,
} as const;

/** Response of PUT /orders/:id/internal-note. */
export interface InternalNoteView {
  internal_note: string | null;
  internal_note_updated_at: Date | null;
  internal_note_updated_by: string | null;
}

/** What a save does to the note (the audit field, never the text). */
export type InternalNoteChange = 'set' | 'changed' | 'cleared';

/** Trimmed note; empty / whitespace-only / null / undefined -> null. */
export function normalizeInternalNote(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : null;
}

/** null when nothing changes, else what the save does. */
export function internalNoteChange(
  stored: string | null,
  next: string | null,
): InternalNoteChange | null {
  if ((stored ?? null) === next) return null;
  if (next === null) return 'cleared';
  return stored ? 'changed' : 'set';
}

/**
 * True when the client's `expected_updated_at` (the stamp it loaded) still
 * matches the stored one. `undefined` = the client did not ask for the check.
 * An unparsable stamp never matches.
 */
export function internalNoteStampMatches(
  expected: string | null | undefined,
  stored: Date | null,
): boolean {
  if (expected === undefined) return true;
  if (expected === null || expected === '') return stored === null;
  if (stored === null) return false;
  const ms = Date.parse(expected);
  return Number.isFinite(ms) && ms === stored.getTime();
}

/** The order without the three note columns (other keys pass through). */
export function withoutInternalNote<T>(order: T): T {
  if (!order || typeof order !== 'object' || Array.isArray(order)) {
    return order;
  }
  if (!INTERNAL_NOTE_KEYS.some((k) => k in (order as object))) return order;
  const out = { ...(order as Record<string, unknown>) };
  for (const k of INTERNAL_NOTE_KEYS) delete out[k];
  return out as T;
}

/** A staff list row with the `has_internal_note` flag for the list icon. */
export function withInternalNoteFlag<T extends object>(
  order: T,
): T & { has_internal_note: boolean } {
  const note = (order as { internal_note?: unknown }).internal_note;
  return {
    ...order,
    has_internal_note: typeof note === 'string' && note.trim().length > 0,
  };
}

/** Neutral "Updated by" label for a platform admin's edit. */
export const INTERNAL_NOTE_ADMIN_LABEL = 'Platform admin';

/**
 * Display label of who edited the note (shown as "Updated by ..."). A
 * platform admin is shown with a neutral label so the store owner never
 * sees the admin's personal email; store staff are shown by email.
 */
export function internalNoteActorLabel(actor: {
  email?: string | null;
  role: string;
  id: string;
}): string {
  if (actor.role === 'ADMIN') return INTERNAL_NOTE_ADMIN_LABEL;
  const email = actor.email?.trim();
  return email || `${actor.role.toLowerCase()}:${actor.id}`;
}

/** Timeline without the internal-note rows (for readers without the note). */
export function withoutInternalNoteRows<T extends { status?: unknown }>(
  timeline: T[] | null | undefined,
): T[] | null | undefined {
  if (!Array.isArray(timeline)) return timeline;
  return timeline.filter((row) => row?.status !== INTERNAL_NOTE_TIMELINE_STATUS);
}
