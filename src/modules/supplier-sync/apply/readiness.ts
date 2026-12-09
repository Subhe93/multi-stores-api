import type { PublishMode } from '../supplier-sync.constants';
import type { ShopProductStatus } from './apply.constants';

// "Ready" and the publish rule (PHASE2-DESIGN 8). Pure.
//
// The import creates drafts. It publishes a model only when the run asks for
// it AND the model is ready AND the status is still the one the import
// wrote. Phase 2 has no price, so nothing is ready and nothing is published.

/** A decimal string as an integer number of 1/10000; null when it is not one. */
export function decimalUnits(amount: unknown): bigint | null {
  if (typeof amount !== 'string') return null;
  const m = /^(-?)(\d{1,12})(?:\.(\d{1,8}))?$/.exec(amount.trim());
  if (!m) return null;
  const units =
    BigInt(m[2]) * 10_000n + BigInt((m[3] ?? '').padEnd(4, '0').slice(0, 4));
  return m[1] === '-' ? -units : units;
}

/** Whether base price + adjustment is above zero. Unreadable amounts: false. */
export function isPriceAboveZero(
  basePrice: unknown,
  priceAdjustment: unknown,
): boolean {
  const base = decimalUnits(basePrice);
  const adjustment = decimalUnits(priceAdjustment);
  if (base === null || adjustment === null) return false;
  return base + adjustment > 0n;
}

export interface ReadinessInput {
  /** The product has a title. */
  has_title: boolean;
  /** Both options (colour and size) are present. */
  has_color_option: boolean;
  has_size_option: boolean;
  /** Decimal as text. Used for the rule only, never reported. */
  base_price: string;
  /** The variants as they will be after the plan. */
  variants: { is_active: boolean; price_adjustment: string }[];
  /** The text is in the store's primary language. */
  text_lang_is_primary: boolean;
  /** A reviewed translation was applied (phase 8). */
  translated: boolean;
}

export type NotReadyReason =
  | 'no_title'
  | 'option_missing'
  | 'no_priced_active_variant'
  | 'untranslated';

/** Why a model is not ready; an empty list = ready. Never names an amount. */
export function notReadyReasons(input: ReadinessInput): NotReadyReason[] {
  const out: NotReadyReason[] = [];
  if (!input.has_title) out.push('no_title');
  if (!input.has_color_option || !input.has_size_option) {
    out.push('option_missing');
  }
  const sellable = input.variants.some(
    (v) =>
      v.is_active && isPriceAboveZero(input.base_price, v.price_adjustment),
  );
  if (!sellable) out.push('no_priced_active_variant');
  if (!input.text_lang_is_primary && !input.translated)
    out.push('untranslated');
  return out;
}

export function isReady(input: ReadinessInput): boolean {
  return notReadyReasons(input).length === 0;
}

/**
 * Whether the run publishes the product: the option says `when_ready`, the
 * model is ready, the product is a draft and that status is the import's own
 * (a status the owner set is never changed here), and the status group is
 * not locked.
 */
export function shouldPublish(input: {
  publish: PublishMode;
  ready: boolean;
  stored_status: ShopProductStatus;
  applied_status: ShopProductStatus;
  status_locked: boolean;
  /** The import holds the product archived. */
  archived: boolean;
}): boolean {
  return (
    input.publish === 'when_ready' &&
    input.ready &&
    !input.archived &&
    !input.status_locked &&
    input.stored_status === 'DRAFT' &&
    input.applied_status === 'DRAFT'
  );
}
