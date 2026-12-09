import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  modelRef,
  refPrefix,
  SHOP_PRODUCT_STATUSES,
  type ShopProductStatus,
} from './apply.constants';
import {
  ApplyShopReader,
  type ShopImage,
  type ShopProduct,
  type ShopReadKey,
  type ShopState,
  type WriteScope,
} from './apply.types';

/*
 * Batch read of the shop rows the planner compares a batch of models with
 * (plans/namez-business/PHASE2-DESIGN.md, section 5.1).
 *
 * Four statements for a batch, whatever its size: the products of the run's
 * creator that carry a model reference of the batch (or whose id the ledger
 * names), their primary-locale translation, their variants and their
 * collection links. A fifth reads the images, only when the run plans
 * images. A batch without any product costs one statement.
 *
 * Every product is read under `creator_id` of the scope; the three child
 * reads are bounded by the ids that first read returned, so a row of another
 * store can never be part of the answer. Read only: this file sends no
 * write. No cost or stock-keeping column is selected.
 */

const PRODUCT_SELECT = {
  id: true,
  external_ref: true,
  status: true,
  brand: true,
  mpn: true,
  base_price: true,
  variant_option_config: true,
  primary_creator_category_id: true,
} as const;

const statusOf = (raw: string): ShopProductStatus =>
  (SHOP_PRODUCT_STATUSES as readonly string[]).includes(raw)
    ? (raw as ShopProductStatus)
    : 'DRAFT';

@Injectable()
export class ShopReader extends ApplyShopReader {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async read(
    scope: WriteScope,
    models: ShopReadKey[],
    opts: { images?: boolean } = {},
  ): Promise<ShopState> {
    const by_code = new Map<string, ShopProduct>();
    if (!models.length) return { by_code, statements: 0 };

    const refToKey = new Map<string, ShopReadKey>();
    for (const m of models) {
      refToKey.set(modelRef(scope.connector_key, m.supplier_code), m);
    }
    const ledgerIds = [
      ...new Set(
        models
          .map((m) => m.product_id)
          .filter((id): id is string => typeof id === 'string' && id !== ''),
      ),
    ];

    let statements = 1;
    const rows = await this.prisma.product.findMany({
      where: {
        creator_id: scope.creator_id,
        OR: [
          { external_ref: { in: [...refToKey.keys()] } },
          ...(ledgerIds.length ? [{ id: { in: ledgerIds } }] : []),
        ],
      },
      select: PRODUCT_SELECT,
    });
    if (!rows.length) return { by_code, statements };

    const products = new Map<string, ShopProduct>();
    for (const r of rows) {
      products.set(r.id, {
        id: r.id,
        external_ref: r.external_ref,
        status: statusOf(r.status),
        brand: r.brand,
        mpn: r.mpn,
        base_price: r.base_price.toString(),
        variant_option_config: r.variant_option_config,
        primary_creator_category_id: r.primary_creator_category_id,
        translation: null,
        variants: [],
        link_ids: [],
        images: [],
      });
    }
    const ids = [...products.keys()];

    statements += 1;
    const translations = await this.prisma.productTranslation.findMany({
      where: { product_id: { in: ids }, locale: scope.primary_locale },
      select: {
        product_id: true,
        locale: true,
        title: true,
        description: true,
        slug: true,
      },
    });
    for (const t of translations) {
      const p = products.get(t.product_id);
      if (!p) continue;
      p.translation = {
        locale: t.locale,
        title: t.title,
        description: t.description,
        slug: t.slug,
      };
    }

    statements += 1;
    const variants = await this.prisma.productVariant.findMany({
      where: { product_id: { in: ids } },
      select: {
        id: true,
        product_id: true,
        external_ref: true,
        options: true,
        is_active: true,
        price_adjustment: true,
      },
      orderBy: { id: 'asc' },
    });
    for (const v of variants) {
      products.get(v.product_id)?.variants.push({
        id: v.id,
        external_ref: v.external_ref,
        options: v.options,
        is_active: v.is_active,
        price_adjustment: v.price_adjustment.toString(),
      });
    }

    statements += 1;
    const links = await this.prisma.productCreatorCategory.findMany({
      where: { product_id: { in: ids } },
      select: { product_id: true, creator_category_id: true },
      orderBy: [{ sort_order: 'asc' }, { creator_category_id: 'asc' }],
    });
    for (const l of links) {
      products.get(l.product_id)?.link_ids.push(l.creator_category_id);
    }

    if (opts.images) {
      statements += 1;
      const images = await this.prisma.productImage.findMany({
        where: { product_id: { in: ids } },
        select: {
          id: true,
          product_id: true,
          url: true,
          variant_id: true,
          sort_order: true,
        },
        orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
      });
      for (const i of images) {
        const image: ShopImage = {
          id: i.id,
          url: i.url,
          variant_id: i.variant_id,
          sort_order: i.sort_order,
        };
        products.get(i.product_id)?.images.push(image);
      }
    }

    // First the products that carry a model's reference.
    const taken = new Set<string>();
    for (const p of products.values()) {
      const key = p.external_ref ? refToKey.get(p.external_ref) : undefined;
      if (key === undefined) continue;
      by_code.set(key.supplier_code, p);
      taken.add(p.id);
    }
    // Then, for a model nothing carries the reference of, the product the
    // ledger names; never a product that belongs to another model.
    const modelPrefix = `${refPrefix(scope.connector_key)}model:`;
    for (const m of models) {
      if (by_code.has(m.supplier_code) || !m.product_id) continue;
      const p = products.get(m.product_id);
      if (!p || taken.has(p.id)) continue;
      if (p.external_ref?.startsWith(modelPrefix)) continue;
      by_code.set(m.supplier_code, p);
      taken.add(p.id);
    }
    return { by_code, statements };
  }
}
