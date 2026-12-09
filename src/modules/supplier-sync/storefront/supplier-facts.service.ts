import { Injectable } from '@nestjs/common';
import { ProductStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  careOf,
  cleanLocale,
  FACTS_MAX_LEDGER_VARIANTS,
  FACTS_MAX_VERSIONS,
  isUuid,
  modelRef,
  modelText,
  parseSupplierRef,
  rangeOf,
  sizeChartOf,
  standardsOf,
  type FactsVersion,
  type SupplierFactsAnswer,
} from './supplier-storefront.views';

/**
 * Supplier facts of one product for its public page (plans/namez-business/
 * PHASE7-DESIGN.md, sections 5.5 and 5.6): model code, brand, composition,
 * weight and pack size, the article number of each variant and the sibling
 * models ("other versions"). Care text is left out until the probe names its
 * field.
 *
 * Reads only: at most seven client calls, which are at most eleven SQL
 * statements (FACTS_MAX_STATEMENTS lists them; a relation in a `select` is
 * its own statement). The product is linked to its ledger row
 * through `Product.external_ref` (`sup:<connector>:model:<code>`), the
 * reference the import writes; a later phase may switch this one method to
 * a ledger column. Null for a product that is not a published product of
 * the store or has no supplier reference.
 *
 * The answer holds no cost, no stock, no login data and no raw payload.
 */
@Injectable()
export class SupplierFactsService {
  constructor(private readonly prisma: PrismaService) {}

  async facts(
    storeId: string,
    rawProductId: unknown,
    rawLocale?: unknown,
  ): Promise<SupplierFactsAnswer | null> {
    if (!isUuid(rawProductId)) return null;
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
    const primary = store.language_config?.primary_locale ?? null;
    const locale = cleanLocale(rawLocale) ?? primary;

    const product = await this.prisma.product.findFirst({
      where: {
        id: rawProductId,
        creator_id: creatorId,
        status: ProductStatus.PUBLISHED,
      },
      select: {
        id: true,
        external_ref: true,
        variants: {
          where: { is_active: true },
          select: { id: true, external_ref: true },
          orderBy: { id: 'asc' },
        },
      },
    });
    const ref = parseSupplierRef(product?.external_ref, 'model');
    if (!product || !ref) return null;

    const connection = await this.prisma.supplierConnection.findFirst({
      where: { store_id: storeId, connector_key: ref.connector },
      select: { id: true },
    });
    if (!connection) return null;

    const variants = product.variants.flatMap((v) => {
      const article = parseSupplierRef(v.external_ref, 'variant');
      return article && article.connector === ref.connector
        ? [{ variant_id: v.id, article: article.code }]
        : [];
    });

    const model = await this.prisma.supplierModel.findFirst({
      where: { connection_id: connection.id, supplier_code: ref.code },
      select: {
        supplier_code: true,
        origin: true,
        gender: true,
        family: true,
        raw: true,
      },
    });
    // The shop row exists, its ledger row does not (yet): the references
    // alone still give the code and the article numbers.
    if (!model) return { model_code: ref.code, variants, versions: [] };

    const ledgerVariants = await this.prisma.supplierVariant.findMany({
      where: {
        connection_id: connection.id,
        model_code: model.supplier_code,
        state: 'ACTIVE',
      },
      select: { raw: true },
      take: FACTS_MAX_LEDGER_VARIANTS,
    });
    const raws = ledgerVariants.map((v) => v.raw as unknown);

    const answer: SupplierFactsAnswer = {
      model_code: model.supplier_code,
      variants,
      versions: await this.versions(
        creatorId,
        connection.id,
        ref.connector,
        model,
        locale,
        primary,
      ),
    };
    const brand = (model.origin ?? '').trim();
    if (brand) answer.brand = brand;
    const composition = modelText(model.raw, 'composition', locale);
    if (composition) answer.composition = composition;
    // Absent until the probe names the field (CARE_TEXT_FIELD).
    const care = careOf(model.raw, locale);
    if (care) answer.care = care;
    const weight = rangeOf(raws, 'weight');
    if (weight) answer.weight = weight;
    const packSize = rangeOf(raws, 'box');
    if (packSize) answer.pack_size = packSize;
    const standards = standardsOf(model.raw);
    if (standards.length) answer.standards = standards;
    const sizeChart = sizeChartOf(model.raw);
    if (sizeChart.length) answer.size_chart = sizeChart;
    return answer;
  }

  /**
   * Sibling models: same connection, same non-empty family, another gender,
   * still in the supplier's catalogue, and published in this store.
   */
  private async versions(
    creatorId: string,
    connectionId: string,
    connector: string,
    model: {
      supplier_code: string;
      gender: string | null;
      family: string | null;
    },
    locale: string | null,
    primary: string | null,
  ): Promise<FactsVersion[]> {
    const family = (model.family ?? '').trim();
    if (!family) return [];
    const siblings = await this.prisma.supplierModel.findMany({
      where: {
        connection_id: connectionId,
        family,
        state: 'ACTIVE',
        supplier_code: { not: model.supplier_code },
      },
      select: { supplier_code: true, gender: true },
      orderBy: { supplier_code: 'asc' },
      take: FACTS_MAX_VERSIONS * 4,
    });
    const others = siblings.filter(
      (s) => (s.gender ?? '') !== (model.gender ?? ''),
    );
    if (others.length === 0) return [];
    const products = await this.prisma.product.findMany({
      where: {
        creator_id: creatorId,
        status: ProductStatus.PUBLISHED,
        external_ref: {
          in: others.map((s) => modelRef(connector, s.supplier_code)),
        },
      },
      select: {
        external_ref: true,
        translations: { select: { locale: true, title: true, slug: true } },
        images: {
          select: { url: true },
          orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
          take: 1,
        },
      },
    });
    const byRef = new Map(products.map((p) => [p.external_ref, p]));
    const out: FactsVersion[] = [];
    for (const sibling of others) {
      const p = byRef.get(modelRef(connector, sibling.supplier_code));
      if (!p) continue;
      const t =
        p.translations.find((x) => x.locale === locale) ??
        p.translations.find((x) => x.locale === primary) ??
        p.translations[0];
      if (!t?.slug) continue;
      out.push({
        slug: t.slug,
        title: t.title,
        gender: sibling.gender,
        image_url: p.images[0]?.url ?? null,
      });
      if (out.length >= FACTS_MAX_VERSIONS) break;
    }
    return out;
  }
}
