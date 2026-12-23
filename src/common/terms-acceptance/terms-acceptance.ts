import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  TERMS_CHECKBOX_ID,
  termsHashInput,
  termsLocale,
  termsMarkdown,
  termsPlainText,
} from '@multi-stores/core/terms-acceptance';
import type { TermsCheckboxSettings } from '../../modules/stores/checkout-settings';

// ── Terms-acceptance checkbox (M190) ────────────────────────────────────────
// A store may require the shopper to accept its purchase terms before paying
// (`checkout_settings.terms_checkbox`, off by default). What was accepted is
// stored on the order (`Order.terms_acceptance`): the links and version come
// from the store settings at that moment, never from the client.
//
// The column holds the buyer's IP and user agent, so PrismaService omits it
// from every read (PRISMA_GLOBAL_OMIT). Reads that show it opt in with
// ORDER_TERMS_ACCEPTANCE_OPT_IN; the store owner and admins get the full
// object, everyone else `publicTermsAcceptance`.
//
// The file lives under common/ (not modules/orders) because the order mail
// helpers import it, and they are also loaded by processes that must not
// reach the orders module (supplier_sync runner isolation).

/**
 * IP / user agent of the browser request. Structurally the security
 * module's `RequestMeta`; declared here so this file (also loaded by the
 * mail helpers) depends on no other feature module.
 */
export interface TermsRequestMeta {
  ip: string | null;
  userAgent: string | null;
}

/** How the acceptance was given: our own checkbox, or the one inside the Kustom iframe. */
export type TermsAcceptanceSource = 'checkbox' | 'kustom';

/** The stored `Order.terms_acceptance` value. */
export interface TermsAcceptance {
  /** Server time of the acceptance (ISO 8601). */
  accepted_at: string;
  /** Absolute URLs (a store-relative setting is resolved at that moment). */
  terms_url: string;
  privacy_url: string;
  refund_url: string | null;
  terms_version: string;
  /** The checkbox sentence the shopper saw, without links. */
  text: string;
  /** Locale of `text`. */
  locale: string;
  source: TermsAcceptanceSource;
  /** sha256 of the urls, version and text (see `termsHashInput`). */
  hash: string;
  ip: string | null;
  user_agent: string | null;
}

/** What a buyer, a guest, the confirmation page and the email may see. */
export type PublicTermsAcceptance = Omit<
  TermsAcceptance,
  'ip' | 'user_agent' | 'hash'
>;

/**
 * `KustomCheckoutSession.terms_context`: the acceptance without its time and
 * source, snapshotted when the session is created.
 */
export type TermsContext = Omit<TermsAcceptance, 'accepted_at' | 'source'>;

/** `omit` of an order read that needs the globally omitted column. */
export const ORDER_TERMS_ACCEPTANCE_OPT_IN = {
  terms_acceptance: false,
} as const;

export const CHECKOUT_TERMS_NOT_ACCEPTED = 'CHECKOUT_TERMS_NOT_ACCEPTED';

/** `reason` of the Kustom validation redirect when the box was not ticked. */
export const TERMS_NOT_ACCEPTED_REASON = 'terms_not_accepted';

const MAX_USER_AGENT = 300;

/** 400 of an order (or Kustom session) placed without the required acceptance. */
export function termsNotAccepted(): BadRequestException {
  return new BadRequestException({
    code: CHECKOUT_TERMS_NOT_ACCEPTED,
    message: 'You must accept the purchase terms to place this order.',
  });
}

/** A stored link as an absolute URL: a store-relative path gets the store base. */
export function resolveTermsLink(link: string, storeBase: string): string {
  if (!link.startsWith('/')) return link;
  return `${storeBase.replace(/\/+$/, '')}${link}`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function text(value: unknown, max?: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return max ? trimmed.slice(0, max) : trimmed;
}

export interface TermsContextInput {
  /** The store's enabled checkbox (`termsCheckboxOf(store.checkout_settings)`). */
  settings: TermsCheckboxSettings;
  /** Public base of the store (`resolveStoreBase`), for relative links. */
  storeBase: string;
  /** Locale the checkbox was shown in. */
  locale: string | null | undefined;
  /** IP / user agent of the browser request, when there is one. */
  meta?: TermsRequestMeta | null;
}

/** Links, version, text and hash as the shopper is shown them now. */
export function buildTermsContext(input: TermsContextInput): TermsContext {
  const { settings, storeBase } = input;
  const locale = termsLocale(input.locale);
  const fields = {
    terms_url: resolveTermsLink(settings.terms_url, storeBase),
    privacy_url: resolveTermsLink(settings.privacy_url, storeBase),
    refund_url: settings.refund_url
      ? resolveTermsLink(settings.refund_url, storeBase)
      : null,
    terms_version: settings.terms_version,
    text: termsPlainText(locale),
  };
  return {
    ...fields,
    locale,
    hash: sha256Hex(termsHashInput(fields)),
    ip: text(input.meta?.ip),
    user_agent: text(input.meta?.userAgent, MAX_USER_AGENT),
  };
}

/**
 * True while a session snapshot still describes what the store asks for
 * now: the same resolved links and the same version. Locale, text, IP and
 * user agent are left out on purpose, they belong to the visit.
 */
export function termsContextMatches(
  context: TermsContext,
  settings: TermsCheckboxSettings,
  storeBase: string,
): boolean {
  return (
    context.terms_url === resolveTermsLink(settings.terms_url, storeBase) &&
    context.privacy_url === resolveTermsLink(settings.privacy_url, storeBase) &&
    context.refund_url ===
      (settings.refund_url
        ? resolveTermsLink(settings.refund_url, storeBase)
        : null) &&
    context.terms_version === settings.terms_version
  );
}

/** The value stored on the order for an acceptance given now. */
export function buildTermsAcceptance(
  input: TermsContextInput & { source: TermsAcceptanceSource; now?: Date },
): TermsAcceptance {
  return termsAcceptanceFromContext(
    buildTermsContext(input),
    input.source,
    input.now,
  );
}

/** A session snapshot turned into the order value at the time of acceptance. */
export function termsAcceptanceFromContext(
  context: TermsContext,
  source: TermsAcceptanceSource,
  now: Date = new Date(),
): TermsAcceptance {
  return {
    accepted_at: now.toISOString(),
    terms_url: context.terms_url,
    privacy_url: context.privacy_url,
    refund_url: context.refund_url,
    terms_version: context.terms_version,
    text: context.text,
    locale: context.locale,
    source,
    hash: context.hash,
    ip: context.ip,
    user_agent: context.user_agent,
  };
}

function isRow(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reads a stored `terms_context` defensively: null unless the links, the
 * version, the text and the hash are all there.
 */
export function readTermsContext(raw: unknown): TermsContext | null {
  if (!isRow(raw)) return null;
  const termsUrl = text(raw.terms_url);
  const privacyUrl = text(raw.privacy_url);
  const version = text(raw.terms_version);
  const sentence = text(raw.text);
  const hash = text(raw.hash);
  if (!termsUrl || !privacyUrl || !version || !sentence || !hash) return null;
  return {
    terms_url: termsUrl,
    privacy_url: privacyUrl,
    refund_url: text(raw.refund_url),
    terms_version: version,
    text: sentence,
    locale: text(raw.locale) ?? 'en',
    hash,
    ip: text(raw.ip),
    user_agent: text(raw.user_agent, MAX_USER_AGENT),
  };
}

/** Reads a stored `Order.terms_acceptance` defensively (null when unusable). */
export function readTermsAcceptance(raw: unknown): TermsAcceptance | null {
  if (!isRow(raw)) return null;
  const context = readTermsContext(raw);
  const acceptedAt = text(raw.accepted_at);
  if (!context || !acceptedAt || Number.isNaN(Date.parse(acceptedAt)))
    return null;
  return {
    ...termsAcceptanceFromContext(
      context,
      raw.source === 'kustom' ? 'kustom' : 'checkbox',
    ),
    accepted_at: acceptedAt,
  };
}

/**
 * The acceptance without the IP, the user agent and the hash: what a buyer,
 * a guest, the confirmation page and the email get. Null for an order
 * without one.
 */
export function publicTermsAcceptance(
  raw: unknown,
): PublicTermsAcceptance | null {
  if (!isRow(raw)) return null;
  // Built key by key (never a spread of the stored value), and without
  // needing the hash, so projecting an already public value is a no-op.
  const acceptedAt = text(raw.accepted_at);
  const termsUrl = text(raw.terms_url);
  const privacyUrl = text(raw.privacy_url);
  const version = text(raw.terms_version);
  const sentence = text(raw.text);
  if (!acceptedAt || Number.isNaN(Date.parse(acceptedAt))) return null;
  if (!termsUrl || !privacyUrl || !version || !sentence) return null;
  return {
    accepted_at: acceptedAt,
    terms_url: termsUrl,
    privacy_url: privacyUrl,
    refund_url: text(raw.refund_url),
    terms_version: version,
    text: sentence,
    locale: text(raw.locale) ?? 'en',
    source: raw.source === 'kustom' ? 'kustom' : 'checkbox',
  };
}

/**
 * An order as a non-staff reader gets it: `terms_acceptance` becomes the
 * public projection, or disappears when the order has none (so orders of
 * stores without the checkbox keep their shape). Other values pass through.
 */
export function withPublicTermsAcceptance<T>(order: T): T {
  if (!isRow(order) || !('terms_acceptance' in order)) return order;
  const { terms_acceptance: raw, ...rest } = order;
  const view = publicTermsAcceptance(raw);
  return (view ? { ...rest, terms_acceptance: view } : rest) as T;
}

/** An order without the key at all (providers). */
export function withoutTermsAcceptance<T>(order: T): T {
  if (!isRow(order) || !('terms_acceptance' in order)) return order;
  const { terms_acceptance: _t, ...rest } = order;
  void _t;
  return rest as T;
}

// ── Kustom iframe checkbox ──────────────────────────────────────────────────

/** One entry of Kustom's `options.additional_checkboxes`. */
export interface KustomTermsCheckbox {
  id: string;
  text: string;
  checked: boolean;
  required: boolean;
}

/**
 * The required, never pre-ticked checkbox shown above the pay button inside
 * the Kustom iframe, with the session's own links.
 */
export function kustomTermsCheckbox(
  context: TermsContext,
): KustomTermsCheckbox {
  return {
    id: TERMS_CHECKBOX_ID,
    text: termsMarkdown(context.locale, context.terms_url, context.privacy_url),
    checked: false,
    required: true,
  };
}

/**
 * Whether a Kustom checkout order (validation callback body) reports our
 * checkbox as ticked: `merchant_requested.additional_checkboxes` holds
 * `{ id: 'terms_acceptance', checked: true }`. The body is untrusted input;
 * anything else is "not accepted".
 */
export function kustomTermsChecked(body: unknown): boolean {
  if (!isRow(body) || !isRow(body.merchant_requested)) return false;
  const boxes = body.merchant_requested.additional_checkboxes;
  if (!Array.isArray(boxes)) return false;
  return boxes.some(
    (box) => isRow(box) && box.id === TERMS_CHECKBOX_ID && box.checked === true,
  );
}

/**
 * Whether a Kustom checkout order carries any checkbox state at all
 * (`merchant_requested.additional_checkboxes` is a list). False means the
 * payload says nothing about our checkbox, which is not the same as
 * "unticked": the caller then reads the order from Kustom.
 */
export function kustomTermsReported(body: unknown): boolean {
  return (
    isRow(body) &&
    isRow(body.merchant_requested) &&
    Array.isArray(body.merchant_requested.additional_checkboxes)
  );
}
