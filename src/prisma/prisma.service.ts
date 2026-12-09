import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/**
 * Columns that no query returns unless it asks for them explicitly (a
 * `select` naming the column, or `omit: { <column>: false }` on the query):
 *   - Store.meta_capi_token: the encrypted Meta Conversions API token. Store
 *     rows are returned whole by many endpoints (owner, admin, provider,
 *     public), so the column is kept out of every read by default.
 *   - Order.tracking_context: the buyer's IP / user agent / Meta cookies,
 *     read only by MetaConversionsService.
 *   - ProductTranslation.email_note: the per-product order confirmation
 *     note (headless booking E2). Translations are read with
 *     `translations: true` by the storefront, cart, page builder and more,
 *     so the note is kept out of all of them; only the mail include and the
 *     owner product read / update / duplicate opt in.
 *   - ProductImage.alt_translations: alt text per locale (M170 A). Image
 *     rows are returned whole by lists, cards, the cart, feeds and the
 *     importer, so the column is kept out of all of them; only the owner
 *     product read / update / duplicate and the storefront product page
 *     opt in.
 *   - SupplierConnection.credentials_enc: the encrypted supplier login of
 *     the supplier_sync app. Only the verify call and the sync runner opt
 *     in, each with an explicit select.
 *   - SupplierVariant.cost_amount / price_base_amount / price_detail: the
 *     account's confidential supplier prices. Only the sync runner opts in
 *     (report figures), with an explicit select.
 *   - SupplierVariant.sale_base_amount and SupplierPendingPrice.base_amount:
 *     the supplier base a sale price (or a proposed one) was computed from,
 *     confidential like the columns above. Only the price resolver of the
 *     supplier_sync app opts in, with an explicit select.
 * The generated types still list these columns, so treat them as absent
 * unless the query opted in.
 */
export const PRISMA_GLOBAL_OMIT = {
  store: { meta_capi_token: true },
  order: { tracking_context: true },
  productTranslation: { email_note: true },
  productImage: { alt_translations: true },
  supplierConnection: { credentials_enc: true },
  supplierVariant: {
    cost_amount: true,
    price_base_amount: true,
    price_detail: true,
    sale_base_amount: true,
  },
  supplierPendingPrice: { base_amount: true },
} as const;

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    super({ omit: PRISMA_GLOBAL_OMIT });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
