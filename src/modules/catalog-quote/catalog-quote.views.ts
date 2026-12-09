// Answer shapes of the owner routes (plain objects, numbers instead of
// Decimal). Never part of a public answer: they hold contact data.
import type {
  QuoteRequest,
  QuoteRequestEvent,
  QuoteRequestLine,
} from '@prisma/client';
import { MAIL_PENDING_STALE_MS } from './catalog-quote.constants';

export interface QuoteMailState {
  status: string;
  at: Date | null;
  /** Still PENDING long after the request: shown as "not sent". */
  stale: boolean;
  /** Manual resends so far. */
  resends: number;
}

function mailState(
  status: string,
  at: Date | null,
  createdAt: Date,
  now: Date,
  resends: number,
): QuoteMailState {
  return {
    status,
    at,
    stale:
      status === 'PENDING' &&
      now.getTime() - createdAt.getTime() > MAIL_PENDING_STALE_MS,
    resends,
  };
}

export function toQuoteListItem(r: QuoteRequest, now: Date) {
  return {
    id: r.id,
    number: r.number,
    status: r.status,
    created_at: r.created_at,
    company: r.company,
    name: r.name,
    email: r.email,
    currency: r.currency,
    total_pieces: r.total_pieces,
    estimated_total: Number(r.estimated_total),
    mail_owner: mailState(
      r.mail_owner_status,
      r.mail_owner_at,
      r.created_at,
      now,
      0,
    ).stale
      ? 'NOT_SENT'
      : r.mail_owner_status,
    mail_customer: mailState(
      r.mail_customer_status,
      r.mail_customer_at,
      r.created_at,
      now,
      0,
    ).stale
      ? 'NOT_SENT'
      : r.mail_customer_status,
  };
}

export type QuoteListItem = ReturnType<typeof toQuoteListItem>;

export function toQuoteLineView(l: QuoteRequestLine) {
  return {
    id: l.id,
    position: l.position,
    product_id: l.product_id,
    variant_id: l.variant_id,
    title: l.title,
    product_slug: l.product_slug,
    supplier_ref: l.supplier_ref,
    model_ref: l.model_ref,
    colour: l.colour,
    size: l.size,
    options: l.options,
    image_url: l.image_url,
    quantity: l.quantity,
    list_unit_price: Number(l.list_unit_price),
    unit_price: Number(l.unit_price),
    tier_label: l.tier_label,
    tier_pct: Number(l.tier_pct),
    line_total: Number(l.line_total),
  };
}

/** Resends of one mail, counted from the RESEND events of the request. */
export function resendCount(
  events: readonly Pick<QuoteRequestEvent, 'type' | 'data'>[],
  target: 'owner' | 'customer',
): number {
  return events.filter(
    (e) =>
      e.type === 'RESEND' &&
      !!e.data &&
      typeof e.data === 'object' &&
      (e.data as { target?: unknown }).target === target,
  ).length;
}

export function toQuoteDetail(
  r: QuoteRequest & { lines: QuoteRequestLine[]; events: QuoteRequestEvent[] },
  now: Date,
  viewerId: string,
) {
  return {
    id: r.id,
    number: r.number,
    status: r.status,
    created_at: r.created_at,
    updated_at: r.updated_at,
    contact: {
      name: r.name,
      company: r.company,
      org_number: r.org_number,
      email: r.email,
      phone: r.phone,
      needed_by: r.needed_by ? r.needed_by.toISOString().slice(0, 10) : null,
      print_choice: r.print_choice,
      message: r.message,
    },
    locale: r.locale,
    host: r.host,
    currency: r.currency,
    total_pieces: r.total_pieces,
    estimated_total: Number(r.estimated_total),
    pricing: r.pricing,
    internal_note: r.internal_note,
    mail: {
      owner: mailState(
        r.mail_owner_status,
        r.mail_owner_at,
        r.created_at,
        now,
        resendCount(r.events, 'owner'),
      ),
      customer: mailState(
        r.mail_customer_status,
        r.mail_customer_at,
        r.created_at,
        now,
        resendCount(r.events, 'customer'),
      ),
    },
    lines: r.lines.map(toQuoteLineView),
    events: r.events.map((e) => ({
      id: e.id,
      type: e.type,
      actor_role: e.actor_role,
      // The owner's own actions are shown as theirs; no user row is read.
      by_me: !!e.actor_id && e.actor_id === viewerId,
      data: e.data,
      created_at: e.created_at,
    })),
  };
}

export type QuoteDetail = ReturnType<typeof toQuoteDetail>;
