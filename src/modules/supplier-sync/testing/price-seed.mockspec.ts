import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { LedgerSeedFile } from '../apply/apply.types';
import { pickPrice, priceDetail } from '../connectors/price-pick';
import { normalizePriceRow } from '../connectors/roly/roly.normalize';
import { ROLY_FIELDS, ROLY_SHAPES } from '../connectors/roly/roly.shapes';
import { checkRows } from '../connectors/shape-check';
import type { NormalizedPrice } from '../connectors/supplier-connector';
import { DEFAULT_RULE_SET } from '../pricing/pricing.constants';
import type {
  RuleSetStatus,
  SupplierPriceState,
} from '../pricing/pricing.constants';
import type { PriceRule, RuleSet } from '../pricing/pricing.types';
import { loadPilotLedger } from './pilot-seed.mockspec';

/*
 * The PRICES of the 30-model pilot, for the specs of phase 3 (sale prices
 * and the REPRICE run; plans/namez-business/PHASE3-DESIGN.md, 14.3 and 14.5).
 *
 * Two files, two jobs:
 *
 *   pilot-30/pilot-30.prices.json     supplier price ROWS in the documented
 *                                     shape (gen-prices.mjs). INVENTED data.
 *   price-hand-table/expected.json    the sale prices those rows MUST give,
 *                                     derived without the code under test
 *                                     (by hand, then Python decimal; see the
 *                                     README next to it).
 *
 * This helper turns the rows into ledger amounts with the connector's OWN
 * code (shape check, normalizePriceRow, pickPrice, priceDetail), the way a run joins the
 * price list with the catalogue, and writes them to a THROWAWAY database on
 * top of a pilot ledger (testing/pilot-seed.mockspec.ts). It never computes
 * a sale price: expected numbers come from expected.json only.
 *
 * Private data: the amounts are invented, but they sit in the private ledger
 * columns. A spec must not print them in a failure text of a real run.
 * It writes supplier tables only. No shop table is touched.
 */

const PRICES_FILE = join(__dirname, 'pilot-30', 'pilot-30.prices.json');
const EXPECTED_FILE = join(__dirname, 'price-hand-table', 'expected.json');
const CHUNK = 100;
/** The currency the connector expects a price row in. */
const EXPECTED_CURRENCY = 'EUR';

type Row = Record<string, unknown>;

// -- The price rows -----------------------------------------------------------

/** Shape of `pilot-30.prices.json`. */
export interface PilotPricesFile {
  notice: string;
  source: string;
  compared_with_real_data: boolean;
  counts: Record<string, number>;
  cases: {
    zero_price_skus: string[];
    no_price_row_skus: string[];
    non_eur_skus: string[];
    unparsed_price_skus: string[];
    model_example: string;
    one_price_model: string;
    float_base_models: string[];
    outlet_only_model: string;
    outlet_cheaper_model: string;
    eight_levels_model: string;
    three_levels_model: string;
    four_decimals_models: string[];
    limits_model: string;
    model_without_product: string;
    model_without_rows: string;
    model_all_zero: string;
    no_discount_model: string;
    wide_tiers_model: string;
    one_variant_model: string;
    stamina_fixed_models: string[];
    stamina_range_models: string[];
    stamina_two_ranges_model: string;
    long_code_model: string;
    price_row_without_variant: string;
  };
  rows: Row[];
}

let pricesCache: PilotPricesFile | null = null;

/** The parsed price file (read once, returned as a deep copy). */
export function loadPilotPrices(): PilotPricesFile {
  pricesCache ??= JSON.parse(
    readFileSync(PRICES_FILE, 'utf8'),
  ) as PilotPricesFile;
  return structuredClone(pricesCache);
}

/**
 * The rows as the fake supplier answers them:
 * `{ ...pilotFakeSource(), pricelist: pilotPriceRows() }`.
 */
export function pilotPriceRows(): Row[] {
  return loadPilotPrices().rows;
}

/**
 * The rows as the connector reads them: through its shape check (which puts
 * each row under the field names of its table, whatever the capitals of the
 * answer) and its normaliser. `shape_issues` counts the rows or fields the
 * shape check refused: zero for this fixture.
 */
export function pilotNormalizedPrices(): {
  rows: NormalizedPrice[];
  shape_issues: number;
} {
  let issues = 0;
  const sink = {
    observe: () => undefined,
    issue: () => {
      issues += 1;
    },
  };
  const checked = checkRows(
    'pricelist',
    ROLY_SHAPES.price,
    pilotPriceRows(),
    sink as never,
    ROLY_FIELDS.price.sku,
  );
  const rows: NormalizedPrice[] = [];
  for (const row of checked) {
    const price = normalizePriceRow(row);
    if (price !== null) rows.push(price);
  }
  return { rows, shape_issues: issues };
}

// -- From rows to ledger amounts ----------------------------------------------

export interface PilotPriceSettings {
  /** SupplierConnection.config.price_base. */
  base?: 'confidential' | 'customer';
  /** SupplierConnection.config.price_tier. */
  tier?: 'box' | 'pack' | 'unit';
}

/** What a run stores for one variant of the pilot. PRIVATE amounts. */
export interface PilotLedgerPrice {
  supplier_sku: string;
  /** SupplierVariant.cost_amount. */
  cost: string | null;
  /** SupplierVariant.price_base_amount. */
  base: string | null;
  /** SupplierVariant.price_detail. */
  detail: Record<string, unknown> | null;
  /** SupplierVariant.cost_currency. */
  currency: string;
  /** SupplierVariant.raw.price_state. */
  state: SupplierPriceState;
}

/**
 * The ledger amounts of every pilot variant, by item code: the join of
 * runs/dry-run.executor.ts (the first row of an item code wins; a variant
 * without a row is 'empty'; a row in another currency stores no amount).
 * expected.json holds the prices of the DEFAULT settings (confidential, box)
 * only.
 */
export function pilotLedgerPrices(
  settings: PilotPriceSettings = {},
  file: LedgerSeedFile = loadPilotLedger(),
): Map<string, PilotLedgerPrice> {
  const picked = new Map<
    string,
    Omit<PilotLedgerPrice, 'supplier_sku' | 'currency'> & {
      currency: string | null;
    }
  >();
  for (const row of pilotNormalizedPrices().rows) {
    if (picked.has(row.sku)) continue;
    const pick = pickPrice(row, {
      base: settings.base ?? 'confidential',
      tier: settings.tier ?? 'box',
      expectedCurrency: EXPECTED_CURRENCY,
    });
    picked.set(row.sku, {
      cost: pick.cost,
      base: pick.base,
      state: pick.state,
      detail: priceDetail(row),
      currency: row.currency,
    });
  }
  const out = new Map<string, PilotLedgerPrice>();
  for (const v of file.variants) {
    const price = picked.get(v.supplier_sku) ?? null;
    const state: SupplierPriceState = price ? price.state : 'empty';
    const stored = price !== null && state !== 'currency';
    out.set(v.supplier_sku, {
      supplier_sku: v.supplier_sku,
      cost: stored ? price.cost : null,
      base: stored ? price.base : null,
      detail: stored ? price.detail : null,
      currency: price?.currency ?? EXPECTED_CURRENCY,
      state,
    });
  }
  return out;
}

/** Where a price seed is written: the connection of a seeded pilot ledger. */
export interface PriceSeedScope {
  connectionId: string;
}

export interface PriceSeedCounts {
  variants: number;
  /** Variants whose price state is 'ok'. */
  priced: number;
  by_state: Record<SupplierPriceState, number>;
}

/**
 * Writes the pilot prices onto the ledger variants of a connection that was
 * seeded with `seedPilotLedger` (same `file`): cost, base, detail, currency
 * and `raw.price_state`. Every variant row must exist; a missing one fails
 * the seed (Prisma P2025), it is never skipped.
 */
export async function seedPilotPrices(
  prisma: Pick<PrismaClient, 'supplierVariant' | '$transaction'>,
  scope: PriceSeedScope,
  settings: PilotPriceSettings = {},
  file: LedgerSeedFile = loadPilotLedger(),
): Promise<PriceSeedCounts> {
  const prices = pilotLedgerPrices(settings, file);
  const counts: PriceSeedCounts = {
    variants: 0,
    priced: 0,
    by_state: { ok: 0, zero: 0, unparsed: 0, empty: 0, currency: 0 },
  };
  for (let i = 0; i < file.variants.length; i += CHUNK) {
    await prisma.$transaction(
      file.variants.slice(i, i + CHUNK).map((v) => {
        const price = prices.get(v.supplier_sku)!;
        counts.variants += 1;
        counts.by_state[price.state] += 1;
        if (price.state === 'ok') counts.priced += 1;
        return prisma.supplierVariant.update({
          where: {
            connection_id_supplier_sku: {
              connection_id: scope.connectionId,
              supplier_sku: v.supplier_sku,
            },
          },
          data: {
            cost_amount: price.cost,
            cost_currency: price.currency,
            price_base_amount: price.base,
            price_detail:
              price.detail === null
                ? Prisma.DbNull
                : (price.detail as Prisma.InputJsonValue),
            raw: {
              ...v.raw,
              price_state: price.state,
            } as unknown as Prisma.InputJsonValue,
          },
          select: { id: true },
        });
      }),
    );
  }
  return counts;
}

/**
 * Moves the supplier base of ONE ledger variant, as a later catalogue read
 * would (the hold and the "price returns" cases). `base: null` takes the
 * price away with the given state word. The cost follows only when given.
 */
export async function setPilotBase(
  prisma: Pick<PrismaClient, 'supplierVariant'>,
  scope: PriceSeedScope,
  supplierSku: string,
  change: {
    base: string | null;
    cost?: string | null;
    state?: SupplierPriceState;
  },
): Promise<void> {
  const where = {
    connection_id_supplier_sku: {
      connection_id: scope.connectionId,
      supplier_sku: supplierSku,
    },
  };
  const row = await prisma.supplierVariant.findUniqueOrThrow({
    where,
    select: { raw: true },
  });
  const raw =
    row.raw && typeof row.raw === 'object' && !Array.isArray(row.raw)
      ? row.raw
      : {};
  await prisma.supplierVariant.update({
    where,
    data: {
      price_base_amount: change.base,
      ...(change.cost === undefined ? {} : { cost_amount: change.cost }),
      raw: {
        ...raw,
        price_state: change.state ?? (change.base === null ? 'empty' : 'ok'),
      },
    },
    select: { id: true },
  });
}

// -- Rule sets ----------------------------------------------------------------

/** The rule sets expected.json holds prices for. */
export const PILOT_RULE_KEYS = ['default', 'fx_1160'] as const;
export type PilotRuleKey = (typeof PILOT_RULE_KEYS)[number];

/**
 * A rule set of the pilot as a fresh, unfrozen object: the code's
 * DEFAULT_RULE_SET, with the rules of the key as expected.json states them
 * ('fx_1160': the SEK rate 11.60 of the rule-change case, T-D3).
 */
export function pilotRuleSet(key: PilotRuleKey = 'default'): RuleSet {
  const set = structuredClone(DEFAULT_RULE_SET) as RuleSet;
  const rules = loadPriceExpected().rule_sets[key];
  for (const rule of set.rules) {
    const wanted = rules[rule.currency];
    if (!wanted) {
      throw new Error(`expected.json has no rule for ${rule.currency}`);
    }
    rule.multiplier = wanted.multiplier;
    rule.fx_rate = wanted.fx_rate;
    rule.round_step = wanted.round_step;
    rule.round_mode = wanted.round_mode;
  }
  return set;
}

export interface PilotRuleSetInput {
  storeId: string;
  connectionId: string;
  /** 1, 2, 3, ... per connection. Default 1. */
  version?: number;
  /**
   * Default 'APPLIED'. At most ONE 'DRAFT' and ONE 'APPLIED' row may exist
   * per connection (partial unique indexes): a second one fails the insert.
   */
  status?: RuleSetStatus;
  ruleSet?: RuleSet;
  /**
   * SupplierPriceRuleSet.fingerprint. Pass the value of `ruleSetFingerprint`
   * (pricing/rule-set.ts) when the code under test compares fingerprints;
   * the default is a stand-in (sha256 of the plain JSON), NOT the canonical
   * one.
   */
  fingerprint?: string;
  note?: string | null;
  appliedRunId?: string | null;
}

/** Creates one SupplierPriceRuleSet row; answers its id. */
export async function addPilotRuleSet(
  prisma: Pick<PrismaClient, 'supplierPriceRuleSet'>,
  input: PilotRuleSetInput,
): Promise<string> {
  const ruleSet = input.ruleSet ?? pilotRuleSet('default');
  const status = input.status ?? 'APPLIED';
  const now = new Date();
  const row = await prisma.supplierPriceRuleSet.create({
    data: {
      connection_id: input.connectionId,
      store_id: input.storeId,
      version: input.version ?? 1,
      status,
      rules: ruleSet as unknown as Prisma.InputJsonValue,
      fingerprint:
        input.fingerprint ??
        createHash('sha256').update(JSON.stringify(ruleSet)).digest('hex'),
      note: input.note ?? null,
      frozen_at: status === 'DRAFT' ? null : now,
      applied_at: status === 'APPLIED' ? now : null,
      applied_run_id: input.appliedRunId ?? null,
    },
    select: { id: true },
  });
  return row.id;
}

/**
 * Removes the price rows of a store id (the caller's own) that
 * `removePilotLedger` does not know: call it BEFORE that helper.
 */
export async function removePilotPriceRows(
  prisma: Pick<PrismaClient, 'supplierPriceRuleSet' | 'supplierPendingPrice'>,
  storeId: string,
): Promise<void> {
  await prisma.supplierPendingPrice.deleteMany({
    where: { store_id: storeId },
  });
  await prisma.supplierPriceRuleSet.deleteMany({
    where: { store_id: storeId },
  });
}

// -- The expected prices ------------------------------------------------------

/** Sale prices by currency, two places: { SEK: '76.00', EUR: '8.50' }. */
export type PricesByCurrency = Record<string, string>;
export type OutletMode = 'outlet_excluded' | 'outlet_included';

export interface HandTableRow {
  /** The supplier base as typed in the design ('3.40'). */
  base: string;
  /** A row of the design's table (14.3); false: another base of the pilot. */
  in_design: boolean;
  /** The exact product before rounding, per rule set and currency. */
  exact: Record<PilotRuleKey, PricesByCurrency>;
  default: PricesByCurrency;
  fx_1160: PricesByCurrency;
  /** What naive float arithmetic answers for the EUR rule; null: no trap. */
  float_naive_eur: string | null;
}

export interface ExpectedVariantFacts {
  model_code: string;
  price_state: SupplierPriceState;
  /** The base as the connector stores it ('3.4'); null without a usable one. */
  base: string | null;
  outlet: boolean;
}

export type ExpectedVariantPrice =
  | {
      /** Absolute sale price in the store currency: base_price + adjustment. */
      target: string;
      /** The other currencies of the set (SupplierVariant.sale_alt). */
      alt: PricesByCurrency;
      /** ProductVariant.price_adjustment; may be negative. */
      adjustment: Record<OutletMode, string>;
    }
  /** No usable base: hidden, no price written. */
  | { target: null; hidden: true };

export interface ExpectedModelPrices {
  /** At least one variant has a price. */
  priced: boolean;
  /**
   * Product.base_price: the lowest target among the variants that will be
   * active, per outlet choice of the connection; null = no price write.
   */
  base_price: Record<OutletMode, string | null>;
  variants: Record<string, ExpectedVariantPrice>;
}

/** Shape of `price-hand-table/expected.json`. */
export interface PriceExpectedFile {
  notice: string;
  source: string;
  compared_with_real_data: boolean;
  rule_sets: Record<PilotRuleKey, Record<string, PriceRule>>;
  hand_table: HandTableRow[];
  model_example: {
    bases: string[];
    targets: string[];
    base_price: string;
    adjustments: string[];
  };
  bands: {
    pcts: number[];
    round_step: string;
    rows: { listed: string; prices: string[] }[];
  };
  pilot: {
    store_currency: string;
    counts: {
      models: number;
      models_with_product: number;
      models_priced: number;
      models_unpriced: number;
      variants: number;
      variants_priced: number;
      variants_unpriced: number;
      by_price_state: Record<SupplierPriceState, number>;
      outlet_variants: number;
      distinct_bases: number;
    };
    models: Record<
      string,
      { origin: string | null; product: boolean; variants: number }
    >;
    variants: Record<string, ExpectedVariantFacts>;
    expected: Record<PilotRuleKey, Record<string, ExpectedModelPrices>>;
  };
}

let expectedCache: PriceExpectedFile | null = null;

/** The parsed expected file (read once, returned as a deep copy). */
export function loadPriceExpected(): PriceExpectedFile {
  expectedCache ??= JSON.parse(
    readFileSync(EXPECTED_FILE, 'utf8'),
  ) as PriceExpectedFile;
  return structuredClone(expectedCache);
}

/** What the shop rows of one pilot model must hold after an apply. */
export interface ExpectedShopModel {
  supplier_code: string;
  /**
   * The import writes a product for the model. False (PO6402): REPRICE has
   * nothing to write; the numbers are what a first import would get.
   */
  product: boolean;
  priced: boolean;
  /** Product.base_price; null = the stored one stays (no priced variant). */
  base_price: string | null;
  variants: Map<
    string,
    {
      price_state: SupplierPriceState;
      outlet: boolean;
      /** base_price + price_adjustment; null = hidden, price not written. */
      target: string | null;
      /** ProductVariant.price_adjustment; null with no target. */
      adjustment: string | null;
      /** SupplierVariant.sale_alt; empty with no target. */
      alt: PricesByCurrency;
    }
  >;
}

/**
 * The expected shop prices of the pilot for a rule set, by model code, as
 * expected.json states them (no arithmetic here). `include_outlet` is the
 * connection's choice: with outlet items left out they are inactive, so they
 * do not count for `base_price` and may carry a negative adjustment.
 *
 * It answers the state after a FIRST apply on a freshly imported pilot with
 * the default price settings (confidential, box). An unpriced variant has no
 * expected adjustment: its stored absolute price must simply not move.
 */
export function expectedPilotPrices(
  key: PilotRuleKey,
  opts: { include_outlet: boolean },
): Map<string, ExpectedShopModel> {
  const file = loadPriceExpected();
  const mode: OutletMode = opts.include_outlet
    ? 'outlet_included'
    : 'outlet_excluded';
  const out = new Map<string, ExpectedShopModel>();
  for (const [code, model] of Object.entries(file.pilot.expected[key])) {
    const variants: ExpectedShopModel['variants'] = new Map();
    for (const [sku, price] of Object.entries(model.variants)) {
      const facts = file.pilot.variants[sku];
      variants.set(sku, {
        price_state: facts.price_state,
        outlet: facts.outlet,
        target: price.target,
        adjustment: price.target === null ? null : price.adjustment[mode],
        alt: price.target === null ? {} : price.alt,
      });
    }
    out.set(code, {
      supplier_code: code,
      product: file.pilot.models[code].product,
      priced: model.priced,
      base_price: model.base_price[mode],
      variants,
    });
  }
  return out;
}
