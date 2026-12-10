import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  ApplyTxRunner,
  effectiveModelState,
  readApplied,
  type WriteScope,
} from '../apply/apply.types';
import { pgSafeJson } from '../connectors/normalize.util';
import { RUN_KIND_STOCK } from '../supplier-sync.constants';
import { readScheduleState, type ScheduleState } from '../schedule/schedule.types';
import {
  STOCK_LEDGER_CHUNK,
  STOCK_LEDGER_SELECT,
  StockLedgerStore,
  type StockLedgerChange,
  type StockLedgerRow,
  type StockWriteScope,
} from './stock.types';

/*
 * The database side of the stock run on the app's OWN tables
 * (plans/namez-business/PHASE4-DESIGN.md, sections 3.3 and 3.8):
 *
 *  - PrismaStockLedgerStore: pages of ledger variants (key and stock columns
 *    only) and the chunked update of the stock columns, one raw statement
 *    per chunk on "SupplierVariant", each chunk in its own short transaction
 *    with the claim check (ApplyTxRunner: lock_timeout 3 s, statement
 *    timeout 15 s);
 *  - StockRunStore: the imported models of the connection (for the shop
 *    stage), the STOCK schedule row (guard baseline, time zone) and the
 *    freshness stamp written at the end of a successful APPLY.
 *
 * Neither names a shop table, a cost or a price column. Provided only by
 * the runner module.
 */

/** The import's transaction scope from a stock scope (ApplyTx reads run_id and owner). */
export function txScope(scope: StockWriteScope): WriteScope {
  return {
    run_id: scope.run_id,
    owner: scope.owner,
    connection_id: scope.connection_id,
    // Not used by the transaction runner; a stock write names no reference
    // and no translation.
    connector_key: '',
    store_id: scope.store_id,
    creator_id: scope.creator_id,
    primary_locale: '',
  };
}

/** A Date as the database stores it (UTC in a column without a time zone). */
const ts = (d: Date | null): Prisma.Sql =>
  Prisma.sql`(${d ? d.toISOString() : null}::timestamptz AT TIME ZONE 'UTC')`;

@Injectable()
export class PrismaStockLedgerStore extends StockLedgerStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tx: ApplyTxRunner,
  ) {
    super();
  }

  readPage(
    connectionId: string,
    afterId: string | null,
    limit: number,
  ): Promise<StockLedgerRow[]> {
    return this.prisma.supplierVariant.findMany({
      where: {
        connection_id: connectionId,
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      orderBy: { id: 'asc' },
      take: limit,
      select: STOCK_LEDGER_SELECT,
    });
  }

  async writeChunk(
    scope: StockWriteScope,
    changes: StockLedgerChange[],
  ): Promise<number> {
    if (!changes.length) return 0;
    if (changes.length > STOCK_LEDGER_CHUNK) {
      throw new RangeError('A stock ledger chunk is larger than allowed');
    }
    const seen = new Set<string>();
    for (const c of changes) {
      if (!c.supplier_sku || seen.has(c.supplier_sku)) {
        throw new RangeError('A stock ledger chunk names an item twice');
      }
      seen.add(c.supplier_sku);
    }
    const values = changes.map(
      (c) =>
        Prisma.sql`(${c.supplier_sku}::text, ${c.stock_qty}::int, ${
          c.stock_detail === null ? null : JSON.stringify(pgSafeJson(c.stock_detail))
        }::jsonb, ${c.stock_incoming_on}::text, ${c.stock_incoming_qty}::int, ${ts(
          c.stock_absent_since,
        )}, ${ts(c.stock_changed_at)})`,
    );
    return this.tx.run(txScope(scope), (tx) =>
      // The stock columns only: never state, missing_count, source_hash or
      // last_seen_run_id, so a stock run cannot contribute to an archive.
      tx.$executeRaw`
        UPDATE "SupplierVariant" AS v
        SET "stock_qty" = d."qty",
            "stock_detail" = d."detail",
            "stock_incoming_on" = d."incoming_on",
            "stock_incoming_qty" = d."incoming_qty",
            "stock_absent_since" = d."absent_since",
            "stock_changed_at" = d."changed_at"
        FROM (VALUES ${Prisma.join(values)})
          AS d("supplier_sku", "qty", "detail", "incoming_on", "incoming_qty", "absent_since", "changed_at")
        WHERE v."connection_id" = ${scope.connection_id}
          AND v."store_id" = ${scope.store_id}
          AND v."supplier_sku" = d."supplier_sku"`,
    );
  }
}

/** An imported model of the connection: its shop product. */
export interface StockShopModel {
  supplier_code: string;
  product_id: string;
}

/** The STOCK schedule row as the run reads it; null when there is none. */
export interface StockScheduleView {
  settings: unknown;
  state: ScheduleState;
  last_ok_at: Date | null;
}

/** What the freshness stamp records of a good run (schedule row `state`). */
export interface StockStampState {
  rows_by_warehouse: Record<string, number>;
  matched_share: number;
  warehouses: string[];
  brand: string;
}

const MODEL_PAGE = 2_000;

@Injectable()
export class StockRunStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tx: ApplyTxRunner,
  ) {}

  /**
   * Models of the connection with a shop product that are not excluded
   * (the owner's exclusion mark wins over the column), in id order.
   */
  async shopModels(connectionId: string): Promise<StockShopModel[]> {
    const out: StockShopModel[] = [];
    for (let after: string | null = null; ; ) {
      const rows: {
        id: string;
        supplier_code: string;
        product_id: string | null;
        state: string;
        applied: Prisma.JsonValue;
      }[] = await this.prisma.supplierModel.findMany({
        where: {
          connection_id: connectionId,
          product_id: { not: null },
          ...(after ? { id: { gt: after } } : {}),
        },
        orderBy: { id: 'asc' },
        take: MODEL_PAGE,
        select: {
          id: true,
          supplier_code: true,
          product_id: true,
          state: true,
          applied: true,
        },
      });
      for (const r of rows) {
        if (!r.product_id) continue;
        if (effectiveModelState(r.state, readApplied(r.applied)) === 'EXCLUDED') {
          continue;
        }
        out.push({ supplier_code: r.supplier_code, product_id: r.product_id });
      }
      if (rows.length < MODEL_PAGE) break;
      after = rows[rows.length - 1].id;
    }
    return out;
  }

  async readSchedule(connectionId: string): Promise<StockScheduleView | null> {
    const row = await this.prisma.supplierSyncSchedule.findFirst({
      where: { connection_id: connectionId, kind: RUN_KIND_STOCK },
      select: { settings: true, state: true, last_ok_at: true },
    });
    if (!row) return null;
    return {
      settings: row.settings,
      state: readScheduleState(row.state),
      last_ok_at: row.last_ok_at,
    };
  }

  /**
   * The freshness stamp (design 3.8): end of a successful stock APPLY, with
   * the small facts the next run's guards compare with. One upsert of the
   * app's own row, under the claim check: a runner that lost the run moves
   * nothing. A row that does not exist yet is created switched off.
   */
  async stamp(
    scope: StockWriteScope,
    at: Date,
    facts: StockStampState,
  ): Promise<void> {
    await this.tx.run(txScope(scope), async (tx) => {
      const row = await tx.supplierSyncSchedule.findFirst({
        where: { connection_id: scope.connection_id, kind: RUN_KIND_STOCK },
        select: { state: true },
      });
      const state = {
        ...readScheduleState(row?.state ?? null),
        rows_by_warehouse: { ...facts.rows_by_warehouse },
        matched_share: Math.min(1, Math.max(0, facts.matched_share)),
        warehouses: [...facts.warehouses],
        brand: facts.brand,
      } as unknown as Prisma.InputJsonValue;
      // An upsert on the unique (connection, kind): a row the owner's
      // schedule route creates at the same moment is updated, not doubled.
      await tx.supplierSyncSchedule.upsert({
        where: {
          connection_id_kind: {
            connection_id: scope.connection_id,
            kind: RUN_KIND_STOCK,
          },
        },
        update: { last_ok_at: at, last_ok_run_id: scope.run_id, state },
        create: {
          connection_id: scope.connection_id,
          store_id: scope.store_id,
          kind: RUN_KIND_STOCK,
          enabled: false,
          last_ok_at: at,
          last_ok_run_id: scope.run_id,
          state,
        },
      });
    });
  }
}
