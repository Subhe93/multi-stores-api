import { Injectable } from '@nestjs/common';
import { ProductStatus } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  buildFactsStockBlock,
  FACTS_STOCK_LEDGER_SELECT,
} from '../stock/stock-facts';
import { RUN_KIND_STOCK } from '../supplier-sync.constants';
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
  weightOf,
  standardsOf,
  type FactsVersion,
  type SupplierFactsAnswer,
} from './supplier-storefront.views';

/**
 * Supplier facts of one product for its public page (plans/namez-business/
 * PHASE7-DESIGN.md, sections 5.5 and 5.6, and WSCLIENTS-CONNECTOR-DESIGN.md
 * section 3.6): model code and model id, brand, composition, weight per
 * piece with its unit, pieces per pack and per box, the smallest quantity
 * and its step, the article number of each variant and the sibling models
 * ("other versions"). Care text is left out: no documented field holds it.
 *
 * Reads only: at most eight client calls, which are at most twelve SQL
 * statements (FACTS_MAX_STATEMENTS lists them; a relation in a `select` is
 * its own statement). The product is linked to its ledger row
 * through `Product.external_ref` (`sup:<connector>:model:<code>`), the
 * reference the import writes; a later phase may switch this one method to
 * a ledger column. Null for a product that is not a published product of
 * the store or has no supplier reference.
 *
 * The answer holds no cost, no login data and no raw payload. Of stock it
 * holds only the `stock` block of PHASE4-DESIGN 3.7 (known / unknown,
 * incoming date and quantity, the freshness stamp): never a quantity on
 * hand, a warehouse or a `state` word.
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
        model_id: true,
        origin: true,
        gender: true,
        sibling_key: true,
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
      // The stock columns feed only the known / incoming flags of the
      // `stock` block (buildFactsStockBlock); no quantity leaves this read.
      select: { raw: true, ...FACTS_STOCK_LEDGER_SELECT },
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
    const modelId = (model.model_id ?? '').trim();
    // Shown beside the model code only when it says something else.
    if (modelId && modelId !== model.supplier_code) answer.model_id = modelId;
    const brand = (model.origin ?? '').trim();
    if (brand) answer.brand = brand;
    const composition = modelText(model.raw, 'composition', locale);
    if (composition) answer.composition = composition;
    // Absent while no field is named (CARE_TEXT_FIELD).
    const care = careOf(model.raw, locale);
    if (care) answer.care = care;
    // Weight of one piece: only with one unit on every variant that has it.
    const weight = weightOf(raws);
    if (weight) {
      answer.weight = weight.range;
      answer.weight_unit = weight.unit;
    }
    const packUnits = rangeOf(raws, 'pack_units');
    if (packUnits) {
      answer.pack_units = packUnits;
      // Kept for a page that still reads the earlier name.
      answer.pack_size = packUnits;
    }
    const boxUnits = rangeOf(raws, 'box_units');
    if (boxUnits) answer.box_units = boxUnits;
    const minQty = rangeOf(raws, 'moq');
    if (minQty) answer.min_qty = minQty;
    const stepQty = rangeOf(raws, 'step_qty');
    if (stepQty) answer.step_qty = stepQty;
    const standards = standardsOf(model.raw);
    if (standards.length) answer.standards = standards;
    const sizeChart = sizeChartOf(model.raw);
    if (sizeChart.length) answer.size_chart = sizeChart;
    // Stock flags (PHASE4-DESIGN 3.7): one more statement, only for a
    // product with synced variants.
    if (variants.length) {
      const schedule = await this.prisma.supplierSyncSchedule.findFirst({
        where: { connection_id: connection.id, kind: RUN_KIND_STOCK },
        select: { last_ok_at: true, settings: true },
      });
      const block = buildFactsStockBlock({
        schedule,
        variantIds: variants.map((v) => v.variant_id),
        ledger: ledgerVariants,
        now: new Date(),
      });
      if (block) answer.stock = block;
    }
    return answer;
  }

  /**
   * Sibling models: same connection, same non-empty sibling key, another
   * gender, still in the supplier's catalogue, and published in this store.
   * The supplier's API has no documented field that links the versions of a
   * design, so the key is null on every model today and the list is empty
   * (no statement is sent). The product family is NOT such a link.
   */
  private async versions(
    creatorId: string,
    connectionId: string,
    connector: string,
    model: {
      supplier_code: string;
      gender: string | null;
      sibling_key: string | null;
    },
    locale: string | null,
    primary: string | null,
  ): Promise<FactsVersion[]> {
    const key = (model.sibling_key ?? '').trim();
    if (!key) return [];
    const siblings = await this.prisma.supplierModel.findMany({
      where: {
        connection_id: connectionId,
        sibling_key: key,
        state: 'ACTIVE',
        supplier_code: { not: model.supplier_code },
      },
      select: { supplier_code: true, gender: true, raw: true },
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
        // The supplier's name of the gender, else its code.
        gender: modelText(sibling.raw, 'gender', locale) ?? sibling.gender,
        image_url: p.images[0]?.url ?? null,
      });
      if (out.length >= FACTS_MAX_VERSIONS) break;
    }
    return out;
  }
}
