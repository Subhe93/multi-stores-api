import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  modelRef,
  refPrefix,
  SHOP_PRODUCT_STATUSES,
  type ShopProductStatus,
} from '../apply/apply.constants';
import type { WriteScope } from '../apply/apply.types';
import {
  ShopPriceReader,
  type ShopPriceBatch,
  type ShopPriceState,
} from './pricing.types';

/*
 * Batch read of the shop price rows a REPRICE run compares its plans with
 * (plans/namez-business/PHASE3-DESIGN.md, section 7.3).
 *
 * Two statements for a batch, whatever its size: the products the ledger
 * points at, read by id AND by `creator_id` of the scope, then their
 * variants, bounded by the ids that first read returned. So a row of another
 * store can never be part of the answer. A batch without any product costs
 * one statement, an empty batch none.
 *
 * Read only: this file sends no write. Only the price columns, the status
 * and the active flag are selected; no cost and no stock-keeping column.
 */

const statusOf = (raw: string): ShopProductStatus =>
  (SHOP_PRODUCT_STATUSES as readonly string[]).includes(raw)
    ? (raw as ShopProductStatus)
    : 'DRAFT';

@Injectable()
export class PrismaShopPriceReader extends ShopPriceReader {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async read(
    scope: WriteScope,
    keys: { supplier_code: string; product_id: string | null }[],
  ): Promise<ShopPriceBatch> {
    const by_code = new Map<string, ShopPriceState>();
    const ids = [
      ...new Set(
        keys
          .map((k) => k.product_id)
          .filter((id): id is string => typeof id === 'string' && id !== ''),
      ),
    ];
    if (!ids.length) return { by_code, statements: 0 };

    let statements = 1;
    const rows = await this.prisma.product.findMany({
      where: { id: { in: ids }, creator_id: scope.creator_id },
      select: { id: true, external_ref: true, base_price: true, status: true },
    });
    if (!rows.length) return { by_code, statements };

    const products = new Map<
      string,
      { external_ref: string | null; state: ShopPriceState }
    >();
    for (const r of rows) {
      products.set(r.id, {
        external_ref: r.external_ref,
        state: {
          product_id: r.id,
          base_price: r.base_price.toFixed(2),
          status: statusOf(r.status),
          variants: [],
        },
      });
    }

    statements += 1;
    const variants = await this.prisma.productVariant.findMany({
      where: { product_id: { in: [...products.keys()] } },
      select: {
        id: true,
        product_id: true,
        price_adjustment: true,
        is_active: true,
      },
      orderBy: { id: 'asc' },
    });
    for (const v of variants) {
      products.get(v.product_id)?.state.variants.push({
        id: v.id,
        price_adjustment: v.price_adjustment.toFixed(2),
        is_active: v.is_active,
      });
    }

    // A product is priced for ONE model: the model whose reference it
    // carries, or, when it carries no model reference of this connector at
    // all, the model the ledger names it for. Never a product that carries
    // another model's reference, and never one product for two models.
    const modelPrefix = `${refPrefix(scope.connector_key)}model:`;
    const taken = new Set<string>();
    const sorted = [...keys].sort((a, b) =>
      a.supplier_code < b.supplier_code
        ? -1
        : a.supplier_code > b.supplier_code
          ? 1
          : 0,
    );
    for (const key of sorted) {
      if (!key.product_id || by_code.has(key.supplier_code)) continue;
      const p = products.get(key.product_id);
      if (!p || taken.has(key.product_id)) continue;
      const own = modelRef(scope.connector_key, key.supplier_code);
      if (p.external_ref !== own && p.external_ref?.startsWith(modelPrefix)) {
        continue;
      }
      by_code.set(key.supplier_code, p.state);
      taken.add(key.product_id);
    }
    return { by_code, statements };
  }
}
