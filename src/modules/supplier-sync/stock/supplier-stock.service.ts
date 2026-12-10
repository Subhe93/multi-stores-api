import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import { RUN_KIND_STOCK } from '../supplier-sync.constants';
import { resolveConfig } from '../supplier-sync.views';
import { resolveStockSchedule } from '../schedule/schedule.types';
import type { StockSummaryView } from './stock.types';

/**
 * GET /stock/summary (PHASE4-DESIGN 14.1): counts for the owner screen,
 * read from the app's own ledger table and schedule row. No per-item list,
 * no quantity of a single item, no warehouse detail and no cost field.
 * "Known" follows isStockKnown (stock/stock.types.ts): a number exists and
 * the sku was not absent for longer than the stale limit.
 */
@Injectable()
export class SupplierStockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: SupplierConnectionService,
    private readonly connectors: ConnectorRegistry,
  ) {}

  async summary(storeId: string): Promise<StockSummaryView> {
    await this.connection.assertIndependent(storeId);
    const row = await this.connection.findRow(storeId);
    const connector = row ? this.connectors.find(row.connector_key) : null;
    const empty: StockSummaryView = {
      variants: 0,
      known: 0,
      unknown: 0,
      zero: 0,
      with_incoming: 0,
      last_ok_at: null,
      stale: false,
      stale_after_h: resolveStockSchedule(null).stale_after_h,
      warehouses: [],
    };
    if (!row || !connector) return empty;
    const warehouses = resolveConfig(
      row.config,
      connector.capabilities(),
    ).warehouses;
    const schedule = await this.prisma.supplierSyncSchedule.findFirst({
      where: { connection_id: row.id, kind: RUN_KIND_STOCK },
      select: { settings: true, last_ok_at: true },
    });
    const staleAfterH = resolveStockSchedule(schedule?.settings).stale_after_h;
    const now = new Date();
    const staleFrom = new Date(now.getTime() - staleAfterH * 3_600_000);
    const today = now.toISOString().slice(0, 10);
    const active = {
      connection_id: row.id,
      store_id: storeId,
      state: 'ACTIVE',
    };
    const knownWhere = {
      ...active,
      stock_qty: { not: null },
      OR: [
        { stock_absent_since: null },
        { stock_absent_since: { gte: staleFrom } },
      ],
    };
    const [variants, known, zero, withIncoming] = await Promise.all([
      this.prisma.supplierVariant.count({ where: active }),
      this.prisma.supplierVariant.count({ where: knownWhere }),
      this.prisma.supplierVariant.count({
        where: { ...knownWhere, stock_qty: 0 },
      }),
      this.prisma.supplierVariant.count({
        where: { ...active, stock_incoming_on: { gte: today } },
      }),
    ]);
    const lastOk = schedule?.last_ok_at ?? null;
    return {
      variants,
      known,
      unknown: Math.max(0, variants - known),
      zero,
      with_incoming: withIncoming,
      last_ok_at: lastOk ? lastOk.toISOString() : null,
      stale:
        lastOk !== null &&
        now.getTime() - lastOk.getTime() > staleAfterH * 3_600_000,
      stale_after_h: staleAfterH,
      warehouses,
    };
  }
}
