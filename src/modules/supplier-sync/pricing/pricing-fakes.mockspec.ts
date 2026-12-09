/*
 * In-memory doubles for the specs of the price stores, the shop price
 * reader, the price writer and the price resolver: the recording client of
 * the import writer's specs, with `$transaction`, plus small builders. No
 * database, no clock, no network.
 *
 * This file names no confidential ledger column: the rows that carry them
 * are built in the resolver's own spec.
 */
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  fakeClient,
  type Call,
  type Handlers,
} from '../apply/writer-fakes.mockspec';
import { DEFAULT_RULE_SET } from './pricing.constants';
import type {
  PricedVariantInput,
  RuleSet,
  ShopPriceState,
} from './pricing.types';

export type { Call, Handlers };

/** A recording client that also runs interactive transactions on itself. */
export function fakePrisma(handlers: Handlers = {}) {
  const base = fakeClient(handlers);
  let transactions = 0;
  const client: unknown = new Proxy(base.tx as object, {
    get(target, prop) {
      if (prop === '$transaction') {
        return (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
          transactions += 1;
          return fn(base.tx);
        };
      }
      return Reflect.get(target, prop) as unknown;
    },
  });
  return {
    calls: base.calls,
    of: base.of,
    tx: base.tx,
    prisma: client as PrismaService,
    transactions: () => transactions,
  };
}

/** A raw statement a spec recorded, as text and values. */
export function rawOf(call: Call): { text: string; values: unknown[] } {
  const args = call.args as [TemplateStringsArray, ...unknown[]];
  const sql = Prisma.sql(args[0], ...args.slice(1));
  return { text: sql.sql.replace(/\s+/g, ' ').trim(), values: sql.values };
}

/** Every table a raw statement names (a quoted identifier after a keyword). */
export function tablesOf(text: string): string[] {
  const out = new Set<string>();
  const re = /\b(?:UPDATE|INTO|FROM|JOIN)\s+"([A-Za-z]+)"/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.add(m[1]);
  return [...out].sort();
}

/** A copy of the default rule set a spec may change. */
export function ruleSet(over: Partial<RuleSet> = {}): RuleSet {
  const copy = JSON.parse(JSON.stringify(DEFAULT_RULE_SET)) as RuleSet;
  return { ...copy, ...over };
}

/** One ledger variant as the planner takes it. */
export function variantInput(
  sku: string,
  base: string | null,
  over: Partial<PricedVariantInput> = {},
): PricedVariantInput {
  return {
    supplier_sku: sku,
    variant_id: `var-${sku}`,
    base,
    cost: null,
    price_state: base === null ? 'empty' : 'ok',
    wants_active: true,
    sync_deactivated: false,
    last: {
      sale_amount: null,
      sale_base: null,
      sale_state: null,
      sale_rule_version: null,
      pending: null,
    },
    ...over,
  };
}

/** The shop rows of a model: one variant per entry, all with the same base. */
export function shopState(
  basePrice: string,
  variants: { sku: string; adjustment: string; active?: boolean }[],
  over: Partial<ShopPriceState> = {},
): ShopPriceState {
  return {
    product_id: 'prod-1',
    base_price: basePrice,
    status: 'DRAFT',
    variants: variants.map((v) => ({
      id: `var-${v.sku}`,
      price_adjustment: v.adjustment,
      is_active: v.active ?? true,
    })),
    ...over,
  };
}

/** Every string anywhere inside a value (for "no amount leaves" checks). */
export function stringsOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsOf(v, out);
  else if (value instanceof Map) {
    for (const [k, v] of value) {
      stringsOf(k, out);
      stringsOf(v, out);
    }
  } else if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      stringsOf(v, out);
    }
  }
  return out;
}
