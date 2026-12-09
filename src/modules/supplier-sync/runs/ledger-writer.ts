import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { pgSafeJson, pgSafeText } from '../connectors/normalize.util';
import { emptyDiff, type DiffCounts } from './run-state';

/**
 * Writes the supplier ledger: SupplierModel, SupplierVariant and
 * SupplierCategoryMap, and nothing else. No shop table (Product,
 * ProductVariant, CreatorCategory, ...) is read or written here. Every
 * method takes the transaction of the caller, so a batch and the run's
 * resume point commit together.
 */

export interface LedgerScope {
  connectionId: string;
  storeId: string;
  runId: string;
}

export interface LedgerModel {
  /** Model code with its family code (the key). */
  supplier_code: string;
  /** Model id without the family code. */
  model_id: string | null;
  origin: string | null;
  /** Gender code. */
  gender: string | null;
  /** Family code (a product family, not a sibling group). */
  family: string | null;
  /** Link between versions of one design; null until a rule exists. */
  sibling_key: string | null;
  /** No change stamp exists in the supplier's API: always null. */
  source_modified: string | null;
  source_hash: string;
  raw: unknown;
  variant_count: number;
}

export interface LedgerVariant {
  model_code: string;
  supplier_sku: string;
  color_code: string | null;
  size_code: string | null;
  ean: string | null;
  /** Decimal as text (never a float); null when not usable. */
  cost_amount: string | null;
  cost_currency: string;
  /** Base of the sale price, decimal as text; null when not usable. */
  price_base_amount: string | null;
  /** Every tier and range of the price row (private); null without a row. */
  price_detail: unknown;
  source_hash: string;
  raw: unknown;
}

export interface LedgerCategory {
  supplier_cat_id: string;
  parent_cat_id: string | null;
  name_src: Record<string, string | null>;
  brand: string | null;
  sort_order: number | null;
  source_hash: string;
}

type Tx = Prisma.TransactionClient;

const CHUNK = 400;

function chunks<T>(rows: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

// Last line of defence: PostgreSQL refuses U+0000 and a lone surrogate in
// text and jsonb, and one refused row fails the whole batch (and, the row
// being the supplier's, every later run too).
const cut = (v: string | null, max: number) =>
  v === null ? null : pgSafeText(v).slice(0, max);

const json = (v: unknown) => JSON.stringify(pgSafeJson(v));

interface Known {
  source_hash: string;
  last_seen_run_id: string | null;
}

/** new / changed / unchanged of `rows` against the stored hashes. */
function diff<T extends { source_hash: string }>(
  rows: T[],
  keyOf: (row: T) => string,
  known: Map<string, Known>,
): DiffCounts {
  const out = emptyDiff();
  for (const row of rows) {
    const old = known.get(keyOf(row));
    if (!old) out.new += 1;
    else if (old.source_hash !== row.source_hash) out.changed += 1;
    else out.unchanged += 1;
  }
  return out;
}

@Injectable()
export class LedgerWriter {
  async writeCategories(
    tx: Tx,
    scope: LedgerScope,
    rows: LedgerCategory[],
  ): Promise<DiffCounts> {
    if (!rows.length) return emptyDiff();
    const now = new Date();
    const known = new Map<string, Known>();
    for (const part of chunks(
      rows.map((r) => r.supplier_cat_id),
      1000,
    )) {
      const found = await tx.supplierCategoryMap.findMany({
        where: {
          connection_id: scope.connectionId,
          supplier_cat_id: { in: part },
        },
        select: {
          supplier_cat_id: true,
          source_hash: true,
          last_seen_run_id: true,
        },
      });
      for (const f of found) known.set(f.supplier_cat_id, f);
    }
    for (const part of chunks(rows)) {
      const values = part.map(
        (
          r,
        ) => Prisma.sql`(${randomUUID()}, ${scope.connectionId}, ${scope.storeId},
          ${cut(r.supplier_cat_id, 64)}, ${cut(r.parent_cat_id, 64)},
          ${json(r.name_src)}::jsonb, ${cut(r.brand, 16)},
          ${r.sort_order}::int, ${r.source_hash}, 'ACTIVE',
          ${scope.runId}, ${now}, ${now})`,
      );
      await tx.$executeRaw`
        INSERT INTO "SupplierCategoryMap" ("id", "connection_id", "store_id",
          "supplier_cat_id", "parent_cat_id", "name_src", "brand",
          "sort_order", "source_hash", "state", "last_seen_run_id",
          "created_at", "updated_at")
        VALUES ${Prisma.join(values)}
        ON CONFLICT ("connection_id", "supplier_cat_id") DO UPDATE SET
          "parent_cat_id" = EXCLUDED."parent_cat_id",
          "name_src" = EXCLUDED."name_src",
          "brand" = EXCLUDED."brand",
          "sort_order" = EXCLUDED."sort_order",
          "source_hash" = EXCLUDED."source_hash",
          "state" = 'ACTIVE',
          "last_seen_run_id" = EXCLUDED."last_seen_run_id",
          "updated_at" = EXCLUDED."updated_at"`;
    }
    return diff(rows, (r) => r.supplier_cat_id, known);
  }

  async writeModels(
    tx: Tx,
    scope: LedgerScope,
    rows: LedgerModel[],
  ): Promise<DiffCounts> {
    if (!rows.length) return emptyDiff();
    const now = new Date();
    const known = new Map<string, Known>();
    for (const part of chunks(
      rows.map((r) => r.supplier_code),
      1000,
    )) {
      const found = await tx.supplierModel.findMany({
        where: {
          connection_id: scope.connectionId,
          supplier_code: { in: part },
        },
        select: {
          supplier_code: true,
          source_hash: true,
          last_seen_run_id: true,
        },
      });
      for (const f of found) known.set(f.supplier_code, f);
    }
    for (const part of chunks(rows)) {
      const values = part.map(
        (
          r,
        ) => Prisma.sql`(${randomUUID()}, ${scope.connectionId}, ${scope.storeId},
          ${cut(r.supplier_code, 64)}, ${cut(r.model_id, 32)},
          ${cut(r.origin, 16)}, ${cut(r.gender, 64)}, ${cut(r.family, 64)},
          ${cut(r.sibling_key, 64)}, ${cut(r.source_modified, 40)}, ${r.source_hash},
          ${json(r.raw)}::jsonb, ${r.variant_count}, 'ACTIVE', 0,
          ${scope.runId}, ${scope.runId}, ${now}, ${now}, ${now})`,
      );
      await tx.$executeRaw`
        INSERT INTO "SupplierModel" ("id", "connection_id", "store_id",
          "supplier_code", "model_id", "origin", "gender", "family",
          "sibling_key", "source_modified",
          "source_hash", "raw", "variant_count", "state", "missing_count",
          "first_seen_run_id", "last_seen_run_id", "last_seen_at",
          "created_at", "updated_at")
        VALUES ${Prisma.join(values)}
        ON CONFLICT ("connection_id", "supplier_code") DO UPDATE SET
          "model_id" = EXCLUDED."model_id",
          "origin" = EXCLUDED."origin",
          "gender" = EXCLUDED."gender",
          "family" = EXCLUDED."family",
          "sibling_key" = EXCLUDED."sibling_key",
          "source_modified" = EXCLUDED."source_modified",
          "source_hash" = EXCLUDED."source_hash",
          "raw" = EXCLUDED."raw",
          "variant_count" = EXCLUDED."variant_count",
          "state" = 'ACTIVE',
          "missing_count" = 0,
          "last_seen_run_id" = EXCLUDED."last_seen_run_id",
          "last_seen_at" = EXCLUDED."last_seen_at",
          "updated_at" = EXCLUDED."updated_at"`;
    }
    return diff(rows, (r) => r.supplier_code, known);
  }

  /**
   * Variants of one batch. A sku this run already wrote in an earlier batch
   * is a duplicate across models: the first one wins and the sku is
   * returned in `duplicates` (not written again).
   */
  async writeVariants(
    tx: Tx,
    scope: LedgerScope,
    rows: LedgerVariant[],
  ): Promise<{ diff: DiffCounts; duplicates: string[] }> {
    if (!rows.length) return { diff: emptyDiff(), duplicates: [] };
    const now = new Date();
    const known = new Map<string, Known>();
    for (const part of chunks(
      rows.map((r) => r.supplier_sku),
      1000,
    )) {
      const found = await tx.supplierVariant.findMany({
        where: {
          connection_id: scope.connectionId,
          supplier_sku: { in: part },
        },
        select: {
          supplier_sku: true,
          source_hash: true,
          last_seen_run_id: true,
        },
      });
      for (const f of found) known.set(f.supplier_sku, f);
    }
    const duplicates: string[] = [];
    const fresh = rows.filter((r) => {
      if (known.get(r.supplier_sku)?.last_seen_run_id !== scope.runId) {
        return true;
      }
      duplicates.push(r.supplier_sku);
      return false;
    });
    for (const part of chunks(fresh)) {
      const values = part.map(
        (
          r,
        ) => Prisma.sql`(${randomUUID()}, ${scope.connectionId}, ${scope.storeId},
          ${cut(r.model_code, 64)}, ${cut(r.supplier_sku, 64)},
          ${cut(r.color_code, 32)}, ${cut(r.size_code, 32)}, ${cut(r.ean, 32)},
          ${r.cost_amount}::text::decimal(12,4), ${r.cost_currency},
          ${r.price_base_amount}::text::decimal(12,4),
          ${r.price_detail == null ? null : json(r.price_detail)}::jsonb,
          ${r.source_hash},
          ${json(r.raw)}::jsonb, 'ACTIVE', ${scope.runId}, ${now},
          ${now}, ${now})`,
      );
      await tx.$executeRaw`
        INSERT INTO "SupplierVariant" ("id", "connection_id", "store_id",
          "model_code", "supplier_sku", "color_code", "size_code", "ean",
          "cost_amount", "cost_currency", "price_base_amount",
          "price_detail", "source_hash", "raw", "state",
          "last_seen_run_id", "last_seen_at", "created_at", "updated_at")
        VALUES ${Prisma.join(values)}
        ON CONFLICT ("connection_id", "supplier_sku") DO UPDATE SET
          "model_code" = EXCLUDED."model_code",
          "color_code" = EXCLUDED."color_code",
          "size_code" = EXCLUDED."size_code",
          "ean" = EXCLUDED."ean",
          "cost_amount" = EXCLUDED."cost_amount",
          "cost_currency" = EXCLUDED."cost_currency",
          "price_base_amount" = EXCLUDED."price_base_amount",
          "price_detail" = EXCLUDED."price_detail",
          "source_hash" = EXCLUDED."source_hash",
          "raw" = EXCLUDED."raw",
          "state" = 'ACTIVE',
          "last_seen_run_id" = EXCLUDED."last_seen_run_id",
          "last_seen_at" = EXCLUDED."last_seen_at",
          "updated_at" = EXCLUDED."updated_at"`;
    }
    return { diff: diff(fresh, (r) => r.supplier_sku, known), duplicates };
  }

  /**
   * Marks the ledger rows this run did not see as MISSING. Only called for
   * a complete run. Returns how many rows of each kind changed state.
   */
  async markMissing(
    tx: Tx,
    scope: LedgerScope,
  ): Promise<{ models: number; variants: number; categories: number }> {
    const notSeen = {
      connection_id: scope.connectionId,
      state: 'ACTIVE',
      OR: [
        { last_seen_run_id: null },
        { last_seen_run_id: { not: scope.runId } },
      ],
    };
    const models = await tx.supplierModel.updateMany({
      where: notSeen,
      data: { state: 'MISSING', missing_count: { increment: 1 } },
    });
    const variants = await tx.supplierVariant.updateMany({
      where: notSeen,
      data: { state: 'MISSING' },
    });
    const categories = await tx.supplierCategoryMap.updateMany({
      where: notSeen,
      data: { state: 'MISSING' },
    });
    return {
      models: models.count,
      variants: variants.count,
      categories: categories.count,
    };
  }
}
