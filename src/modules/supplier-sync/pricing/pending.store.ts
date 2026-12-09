import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  PENDING_DECIDE_MAX_SKUS,
  PENDING_DECISIONS,
  PENDING_PAGE_LIMIT_MAX,
  PENDING_PAGE_MAX,
  PENDING_STATUSES,
  type PendingStatus,
} from './pricing.constants';
import { PendingPriceStore, type PendingRow } from './pricing.types';
import type { PendingDecision } from './pricing.constants';

/*
 * The owner side of the pending list (plans/namez-business/
 * PHASE3-DESIGN.md, section 8.3): large supplier-side price changes that
 * wait for a decision.
 *
 * Own table only (SupplierPendingPrice), every statement bounded by the
 * connection. The rows hold SALE prices (old, proposed) and a percentage.
 * The supplier amount a proposal was computed from is a private column:
 * it is left out of every read by default and no select of this file names
 * it, so it cannot reach the dashboard from here. The rows themselves are
 * written by the price ledger inside the transaction of a model.
 */

const ROW_SELECT = {
  id: true,
  supplier_sku: true,
  model_code: true,
  currency: true,
  old_amount: true,
  new_amount: true,
  change_pct: true,
  status: true,
  run_id: true,
  decided_by: true,
  decided_at: true,
  created_at: true,
  updated_at: true,
} satisfies Prisma.SupplierPendingPriceSelect;

type StoredRow = Prisma.SupplierPendingPriceGetPayload<{
  select: typeof ROW_SELECT;
}>;

const isStatus = (v: unknown): v is PendingStatus =>
  typeof v === 'string' && (PENDING_STATUSES as readonly string[]).includes(v);

function toRow(r: StoredRow): PendingRow {
  return {
    id: r.id,
    supplier_sku: r.supplier_sku,
    model_code: r.model_code,
    currency: r.currency,
    old_amount: r.old_amount.toFixed(2),
    new_amount: r.new_amount.toFixed(2),
    change_pct: r.change_pct.toFixed(2),
    // An unknown word is shown as closed, never as something to decide.
    status: isStatus(r.status) ? r.status : 'SUPERSEDED',
    run_id: r.run_id,
    decided_by: r.decided_by,
    decided_at: r.decided_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

const DECIDED: Record<PendingDecision, PendingStatus> = {
  approve: 'APPROVED',
  reject: 'REJECTED',
};

@Injectable()
export class PrismaPendingPriceStore extends PendingPriceStore {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async list(input: {
    connection_id: string;
    status: PendingStatus | null;
    page: number;
    limit: number;
  }): Promise<{ rows: PendingRow[]; total: number }> {
    if (input.status !== null && !isStatus(input.status)) {
      return { rows: [], total: 0 };
    }
    const limit = Math.max(
      1,
      Math.min(PENDING_PAGE_LIMIT_MAX, Math.floor(input.limit) || 1),
    );
    const page = Math.max(
      1,
      Math.min(PENDING_PAGE_MAX, Math.floor(input.page) || 1),
    );
    const where: Prisma.SupplierPendingPriceWhereInput = {
      connection_id: input.connection_id,
      ...(input.status === null ? {} : { status: input.status }),
    };
    const [total, rows] = await Promise.all([
      this.prisma.supplierPendingPrice.count({ where }),
      this.prisma.supplierPendingPrice.findMany({
        where,
        select: ROW_SELECT,
        // Newest change first; the item code and the id make it a total
        // order, so two pages never share or skip a row.
        orderBy: [
          { updated_at: 'desc' },
          { supplier_sku: 'asc' },
          { id: 'asc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return { rows: rows.map(toRow), total };
  }

  async counts(
    connectionId: string,
  ): Promise<Partial<Record<PendingStatus, number>>> {
    const groups = await this.prisma.supplierPendingPrice.groupBy({
      by: ['status'],
      where: { connection_id: connectionId },
      _count: { _all: true },
      orderBy: { status: 'asc' },
    });
    const out: Partial<Record<PendingStatus, number>> = {};
    for (const g of groups) {
      if (isStatus(g.status)) out[g.status] = g._count._all;
    }
    return out;
  }

  async decide(input: {
    connection_id: string;
    skus: string[] | 'all';
    decision: PendingDecision;
    user_id: string | null;
  }): Promise<number> {
    if (!(PENDING_DECISIONS as readonly string[]).includes(input.decision)) {
      return 0;
    }
    let skus: string[] | null = null;
    if (input.skus !== 'all') {
      if (!Array.isArray(input.skus)) return 0;
      skus = [
        ...new Set(
          input.skus.filter((s): s is string => typeof s === 'string' && !!s),
        ),
      ].slice(0, PENDING_DECIDE_MAX_SKUS);
      if (!skus.length) return 0;
    }
    // Only a row that still waits is decided: a row a run closed in the
    // meantime, or one decided before, is left as it is.
    const res = await this.prisma.supplierPendingPrice.updateMany({
      where: {
        connection_id: input.connection_id,
        status: 'PENDING',
        ...(skus ? { supplier_sku: { in: skus } } : {}),
      },
      data: {
        status: DECIDED[input.decision],
        decided_by: input.user_id,
        decided_at: new Date(),
      },
    });
    return res.count;
  }
}
