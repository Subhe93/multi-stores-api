import { Injectable } from '@nestjs/common';
import { Prisma, ProductStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  cleanArticleCode,
  cleanLocale,
  codeSpellings,
  modelRef,
  variantRef,
  type SupplierGoAnswer,
} from './supplier-storefront.views';

const productSelect = {
  id: true,
  translations: { select: { locale: true, slug: true } },
} satisfies Prisma.ProductSelect;

type ProductRow = Prisma.ProductGetPayload<{ select: typeof productSelect }>;

/**
 * Article-number lookup of a store (plans/namez-business/PHASE7-DESIGN.md,
 * section 7): a model code, a supplier article number or, for a hand-made
 * product, its mpn / sku, answered with the product's slug.
 *
 * Reads only: at most six client calls, which are at most eight SQL
 * statements (GO_MAX_STATEMENTS lists them; a relation in a `select` is its
 * own statement). Null for everything that is not a published
 * product of this store: a draft, another store's code, a code the ledger
 * knows but the shop does not, and a code of the wrong shape all look the
 * same to the caller.
 */
@Injectable()
export class SupplierGoService {
  constructor(private readonly prisma: PrismaService) {}

  async find(
    storeId: string,
    rawCode: unknown,
    rawLocale?: unknown,
  ): Promise<SupplierGoAnswer | null> {
    const code = cleanArticleCode(rawCode);
    if (!code) return null;
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: {
        creator_id: true,
        is_active: true,
        language_config: { select: { primary_locale: true } },
      },
    });
    if (!store || !store.is_active || !store.creator_id) return null;
    const creatorId = store.creator_id;
    const slugOf = (product: ProductRow): string | null => {
      const wanted = cleanLocale(rawLocale);
      const primary = store.language_config?.primary_locale ?? null;
      const t =
        product.translations.find((x) => x.locale === wanted) ??
        product.translations.find((x) => x.locale === primary) ??
        product.translations[0];
      return t?.slug || null;
    };
    const spellings = codeSpellings(code);

    const connections = await this.prisma.supplierConnection.findMany({
      where: { store_id: storeId },
      select: { id: true, connector_key: true },
      orderBy: { created_at: 'asc' },
    });

    if (connections.length > 0) {
      // 1. A model code: the product the import wrote for it.
      const model = await this.productByRefs(
        creatorId,
        connections.flatMap((c) =>
          spellings.map((s) => modelRef(c.connector_key, s)),
        ),
      );
      if (model) {
        const slug = slugOf(model);
        return slug ? { slug } : null;
      }

      // 2. An article number: the ledger names its model, the shop its variant.
      const ledger = await this.prisma.supplierVariant.findFirst({
        where: {
          connection_id: { in: connections.map((c) => c.id) },
          supplier_sku: { in: spellings },
        },
        select: { connection_id: true, model_code: true, supplier_sku: true },
        orderBy: { created_at: 'asc' },
      });
      if (ledger) {
        const connector = connections.find(
          (c) => c.id === ledger.connection_id,
        )!.connector_key;
        const product = await this.productByRefs(creatorId, [
          modelRef(connector, ledger.model_code),
        ]);
        if (product) {
          // As for a model code: a product without a slug has no page, and
          // the code is not looked up as plain product data as well.
          const slug = slugOf(product);
          if (!slug) return null;
          const variant = await this.prisma.productVariant.findFirst({
            where: {
              product_id: product.id,
              external_ref: variantRef(connector, ledger.supplier_sku),
              is_active: true,
            },
            select: { id: true },
          });
          return variant ? { slug, variant_id: variant.id } : { slug };
        }
        // The ledger knows the code, the shop does not show it: fall through.
      }
    }

    // 3. Plain product data, for a product made by hand.
    const plain = await this.prisma.product.findFirst({
      where: {
        creator_id: creatorId,
        status: ProductStatus.PUBLISHED,
        OR: [{ mpn: { in: spellings } }, { sku: { in: spellings } }],
      },
      select: productSelect,
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    });
    const slug = plain ? slugOf(plain) : null;
    return slug ? { slug } : null;
  }

  /** The store's published product with one of the references. */
  private productByRefs(
    creatorId: string,
    refs: string[],
  ): Promise<ProductRow | null> {
    return this.prisma.product.findFirst({
      where: {
        creator_id: creatorId,
        external_ref: { in: refs },
        status: ProductStatus.PUBLISHED,
      },
      select: productSelect,
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    });
  }
}
