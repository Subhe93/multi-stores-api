import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import type { MediaShopState } from './media-planner';

/**
 * Read-only look at the products of a media batch (PHASE5-DESIGN 10.5):
 * status, option config and the PRODUCT-LEVEL image rows, each product read
 * under the store's creator. A product id of another store, or one the owner
 * deleted, is simply absent from the answer. Writes nothing.
 */
@Injectable()
export class MediaShopReader {
  constructor(private readonly prisma: PrismaService) {}

  async read(
    creatorId: string,
    productIds: readonly string[],
  ): Promise<Map<string, MediaShopState>> {
    const out = new Map<string, MediaShopState>();
    const ids = [...new Set(productIds.filter((id) => !!id))];
    if (!ids.length || !creatorId) return out;
    const products = await this.prisma.product.findMany({
      where: { id: { in: ids }, creator_id: creatorId },
      orderBy: { id: 'asc' },
      select: { id: true, status: true, variant_option_config: true },
    });
    if (!products.length) return out;
    const images = await this.prisma.productImage.findMany({
      where: { product_id: { in: products.map((p) => p.id) }, variant_id: null },
      orderBy: [{ product_id: 'asc' }, { sort_order: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        product_id: true,
        url: true,
        sort_order: true,
        is_featured: true,
      },
    });
    for (const p of products) {
      out.set(p.id, {
        product_id: p.id,
        status: String(p.status),
        config: p.variant_option_config,
        images: [],
      });
    }
    for (const img of images) {
      out.get(img.product_id)?.images.push({
        id: img.id,
        url: img.url,
        sort_order: img.sort_order,
        is_featured: img.is_featured,
      });
    }
    return out;
  }
}
