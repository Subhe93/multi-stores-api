import { resolveStockSchedule } from '../schedule/schedule.types';
import { cleanStockDate, localDate } from './stock-merge';
import {
  isStockKnown,
  type SupplierFactsStockBlock,
  type SupplierFactsStockVariant,
} from './stock.types';

/*
 * The `stock` block of the public supplier facts answer (plans/
 * namez-business/PHASE4-DESIGN.md, sections 3.7 and 3.8). Pure: the facts
 * read passes the rows it selected and the clock.
 *
 * The block says per shop variant whether its stock is known, the next
 * incoming date with its quantity, when stock was last read and whether that
 * read is too old. It holds NO quantity on hand (the number is the product
 * payload's), no warehouse, no `state` word and no cost.
 *
 * It is left out (null) when the setting `publish` is off, when no stock run
 * ever succeeded, or when the product has no synced variant. Staleness is
 * computed here, at read time: nothing has to run for old numbers to turn
 * into "ask us" while the supplier or the sync process is down.
 */

/** The ledger columns the facts read selects for the block. */
export const FACTS_STOCK_LEDGER_SELECT = {
  variant_id: true,
  stock_qty: true,
  stock_absent_since: true,
  stock_incoming_on: true,
  stock_incoming_qty: true,
} as const;

export interface FactsStockLedgerRow {
  variant_id: string | null;
  stock_qty: number | null;
  stock_absent_since: Date | null;
  stock_incoming_on: string | null;
  stock_incoming_qty: number | null;
}

/** The STOCK schedule row as the facts read selects it. */
export interface FactsStockSchedule {
  last_ok_at: Date | null;
  settings: unknown;
}

export function buildFactsStockBlock(input: {
  schedule: FactsStockSchedule | null;
  /** ProductVariant ids of the product's synced variants. */
  variantIds: readonly string[];
  ledger: readonly FactsStockLedgerRow[];
  now: Date;
}): SupplierFactsStockBlock | null {
  const { schedule, variantIds, now } = input;
  if (!schedule?.last_ok_at || !variantIds.length) return null;
  const settings = resolveStockSchedule(schedule.settings);
  if (!settings.publish) return null;
  const staleMs = settings.stale_after_h * 3_600_000;
  const stale = now.getTime() - schedule.last_ok_at.getTime() > staleMs;
  const today = localDate(now, settings.timezone);

  const byVariant = new Map<string, FactsStockLedgerRow>();
  for (const row of input.ledger) {
    if (row.variant_id && !byVariant.has(row.variant_id)) {
      byVariant.set(row.variant_id, row);
    }
  }
  const variants: Record<string, SupplierFactsStockVariant> = {};
  for (const id of variantIds) {
    const row = byVariant.get(id);
    const known =
      row !== undefined &&
      typeof row.stock_qty === 'number' &&
      isStockKnown(
        {
          stock_qty: row.stock_qty,
          stock_absent_since:
            row.stock_absent_since instanceof Date
              ? row.stock_absent_since
              : null,
        },
        settings.stale_after_h,
        now,
      );
    const entry: SupplierFactsStockVariant = { known };
    if (known && row && settings.show_incoming) {
      const date = cleanStockDate(row.stock_incoming_on);
      const qty = row.stock_incoming_qty;
      if (
        date !== null &&
        date >= today &&
        typeof qty === 'number' &&
        Number.isFinite(qty) &&
        qty > 0
      ) {
        entry.incoming = { date, qty: Math.trunc(qty) };
      }
    }
    variants[id] = entry;
  }
  return {
    checked_at: schedule.last_ok_at.toISOString(),
    stale,
    variants,
  };
}
