import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  CATEGORY_MODES,
  categoryModeOf,
  refPrefix,
  type CategoryMode,
} from '../apply/apply.constants';
import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import {
  CATEGORY_ID_MAX,
  type CategoryCollectionView,
  type SupplierCategoriesAnswer,
  type SupplierCategoryView,
  type UpdateCategoryMapDto,
} from '../dto/categories.dto';
import {
  ACTIVE_RUN_STATUSES,
  SAMPLE_TEXT_MAX,
  type MappingErrorCode,
} from '../supplier-sync.constants';
import { resolveConfig, type ConnectionRow } from '../supplier-sync.views';

interface CategoryRow {
  supplier_cat_id: string;
  parent_cat_id: string | null;
  name_src: unknown;
  brand: string | null;
  sort_order: number | null;
  state: string;
  mode: string | null;
  creator_category_id: string | null;
}

const CATEGORY_SELECT = {
  supplier_cat_id: true,
  parent_cat_id: true,
  name_src: true,
  brand: true,
  sort_order: true,
  state: true,
  mode: true,
  creator_category_id: true,
} as const;

/** Deepest level looked at when a tree is walked (guards a parent loop). */
const TREE_WALK_MAX = 16;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Parents before their children; siblings by sort order, then by id. */
export function orderCategoryTree<
  T extends {
    supplier_cat_id: string;
    parent_cat_id: string | null;
    sort_order: number | null;
  },
>(rows: T[]): { row: T; depth: number }[] {
  const ids = new Set(rows.map((r) => r.supplier_cat_id));
  const children = new Map<string | null, T[]>();
  for (const row of rows) {
    // A parent the ledger does not hold makes the row a root.
    const parent =
      row.parent_cat_id !== null &&
      row.parent_cat_id !== row.supplier_cat_id &&
      ids.has(row.parent_cat_id)
        ? row.parent_cat_id
        : null;
    const list = children.get(parent);
    if (list) list.push(row);
    else children.set(parent, [row]);
  }
  const bySort = (a: T, b: T) =>
    (a.sort_order ?? Number.MAX_SAFE_INTEGER) -
      (b.sort_order ?? Number.MAX_SAFE_INTEGER) ||
    (a.supplier_cat_id < b.supplier_cat_id
      ? -1
      : a.supplier_cat_id > b.supplier_cat_id
        ? 1
        : 0);
  const out: { row: T; depth: number }[] = [];
  const seen = new Set<string>();
  const visit = (parent: string | null, depth: number) => {
    if (depth > TREE_WALK_MAX) return;
    for (const row of [...(children.get(parent) ?? [])].sort(bySort)) {
      if (seen.has(row.supplier_cat_id)) continue;
      seen.add(row.supplier_cat_id);
      out.push({ row, depth });
      visit(row.supplier_cat_id, depth + 1);
    }
  };
  visit(null, 0);
  // Rows of a parent loop (no root reaches them) are listed last, as roots.
  for (const row of [...rows].sort(bySort)) {
    if (!seen.has(row.supplier_cat_id)) {
      seen.add(row.supplier_cat_id);
      out.push({ row, depth: 0 });
    }
  }
  return out;
}

/**
 * The category mapping screen (PHASE2-DESIGN 3.6, 17): the supplier's
 * categories with their mode and collection, and the owner's choice per
 * category. The live API writes only the app's own mapping row; the shop
 * reads are the store's own collections. Creating collections and linking
 * products is the runner's work. No work at load.
 */
@Injectable()
export class SupplierCategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: SupplierConnectionService,
    private readonly connectors: ConnectorRegistry,
  ) {}

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'SUPPLIER_CATEGORY_NOT_FOUND' satisfies MappingErrorCode,
      message: 'Supplier category not found',
    });
  }

  private modeInvalid(field: string): BadRequestException {
    return new BadRequestException({
      code: 'SUPPLIER_CATEGORY_MODE_INVALID' satisfies MappingErrorCode,
      message: `Invalid category mapping: ${field}`,
      field,
    });
  }

  private collectionNotFound(): NotFoundException {
    return new NotFoundException({
      code: 'SUPPLIER_COLLECTION_NOT_FOUND' satisfies MappingErrorCode,
      message: 'Choose one of the collections of this store',
    });
  }

  /** The store's creator and primary locale; null when the store is gone. */
  private async storeScope(
    storeId: string,
  ): Promise<{ creatorId: string; locale: string } | null> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { creator_id: true },
    });
    if (!store) return null;
    const lang = await this.prisma.storeLanguageConfig.findUnique({
      where: { store_id: storeId },
      select: { primary_locale: true },
    });
    return {
      creatorId: store.creator_id,
      locale: lang?.primary_locale || 'en',
    };
  }

  /** Name in the first source language, else any name the supplier sent. */
  private nameOf(raw: unknown, langs: string[]): string | null {
    if (!isObject(raw)) return null;
    for (const key of [...langs, ...Object.keys(raw)]) {
      const name = raw[key];
      if (typeof name === 'string' && name.trim()) {
        return name.trim().slice(0, SAMPLE_TEXT_MAX);
      }
    }
    return null;
  }

  /** Ledger models per supplier category id (the app's own table). */
  private async modelCounts(
    connection: ConnectionRow,
    storeId: string,
  ): Promise<Map<string, number>> {
    const rows = await this.prisma.$queryRaw<{ id: string; n: number }[]>`
      SELECT c."id" AS "id", count(*)::int AS "n"
        FROM "SupplierModel" m
        CROSS JOIN LATERAL jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(m."raw"->'category_ids') = 'array'
                    THEN m."raw"->'category_ids'
                    ELSE '[]'::jsonb END) AS c("id")
       WHERE m."connection_id" = ${connection.id}
         AND m."store_id" = ${storeId}
       GROUP BY c."id"`;
    return new Map(rows.map((r) => [r.id, Number(r.n)]));
  }

  // -- GET /categories ---------------------------------------------------------

  async list(storeId: string): Promise<SupplierCategoriesAnswer> {
    await this.connection.assertIndependent(storeId);
    const connection = await this.connection.findRow(storeId);
    if (!connection) return { items: [], total: 0 };
    return this.listOf(storeId, connection);
  }

  private async listOf(
    storeId: string,
    connection: ConnectionRow,
  ): Promise<SupplierCategoriesAnswer> {
    const rows: CategoryRow[] = await this.prisma.supplierCategoryMap.findMany({
      where: { connection_id: connection.id, store_id: storeId },
      select: CATEGORY_SELECT,
    });
    if (!rows.length) return { items: [], total: 0 };
    const connector = this.connectors.find(connection.connector_key);
    const langs = connector
      ? resolveConfig(connection.config, connector.capabilities()).source_langs
      : [];
    const [counts, collections] = await Promise.all([
      this.modelCounts(connection, storeId),
      this.collections(
        storeId,
        connection.connector_key,
        rows
          .map((r) => r.creator_category_id)
          .filter((id): id is string => !!id),
      ),
    ]);
    const items = orderCategoryTree(rows).map(
      ({ row, depth }): SupplierCategoryView => {
        const mode = categoryModeOf(row.mode);
        return {
          id: row.supplier_cat_id,
          parent_id: row.parent_cat_id,
          name: this.nameOf(row.name_src, langs),
          brand: row.brand,
          sort_order: row.sort_order,
          depth,
          state: row.state,
          mode,
          // An ignored category points at no collection, whatever is stored.
          collection:
            mode !== 'IGNORED' && row.creator_category_id
              ? (collections.get(row.creator_category_id) ?? null)
              : null,
          model_count: counts.get(row.supplier_cat_id) ?? 0,
        };
      },
    );
    return { items, total: items.length };
  }

  /** The store's own collections among `ids`, as the screen shows them. */
  private async collections(
    storeId: string,
    connectorKey: string,
    ids: string[],
  ): Promise<Map<string, CategoryCollectionView>> {
    const out = new Map<string, CategoryCollectionView>();
    if (!ids.length) return out;
    const scope = await this.storeScope(storeId);
    if (!scope) return out;
    const rows = await this.prisma.creatorCategory.findMany({
      where: { id: { in: [...new Set(ids)] }, creator_id: scope.creatorId },
      select: {
        id: true,
        slug: true,
        external_ref: true,
        translations: {
          where: { locale: scope.locale },
          select: { name: true },
        },
      },
    });
    const prefix = refPrefix(connectorKey);
    for (const row of rows) {
      out.set(row.id, {
        id: row.id,
        name: row.translations[0]?.name ?? null,
        slug: row.slug,
        managed: row.external_ref?.startsWith(prefix) ?? false,
      });
    }
    return out;
  }

  // -- PUT /categories/:id -----------------------------------------------------

  async update(
    storeId: string,
    supplierCatId: string,
    dto: UpdateCategoryMapDto,
  ): Promise<SupplierCategoryView> {
    await this.connection.assertIndependent(storeId);
    if (!(CATEGORY_MODES as readonly string[]).includes(dto.mode)) {
      throw this.modeInvalid('mode');
    }
    const mode = dto.mode as CategoryMode;
    const target = dto.creator_category_id ?? null;
    if (mode !== 'MAPPED' && target !== null) {
      throw this.modeInvalid('creator_category_id');
    }
    const connection = await this.connection.findRow(storeId);
    if (
      !connection ||
      !supplierCatId ||
      supplierCatId.length > CATEGORY_ID_MAX
    ) {
      throw this.notFound();
    }
    const row = await this.prisma.supplierCategoryMap.findFirst({
      where: {
        connection_id: connection.id,
        store_id: storeId,
        supplier_cat_id: supplierCatId,
      },
      select: { id: true, mode: true, creator_category_id: true },
    });
    if (!row) throw this.notFound();
    if (mode === 'MAPPED') {
      // The collection must be one of this store's own.
      const scope = target === null ? null : await this.storeScope(storeId);
      const collection = scope
        ? await this.prisma.creatorCategory.findFirst({
            where: { id: target!, creator_id: scope.creatorId },
            select: { id: true },
          })
        : null;
      if (!collection) throw this.collectionNotFound();
    }
    // The import reads and writes the mapping rows while it runs.
    const active = await this.prisma.supplierSyncRun.count({
      where: {
        connection_id: connection.id,
        status: { in: ACTIVE_RUN_STATUSES },
      },
    });
    if (active > 0) {
      throw new ConflictException({
        code: 'SUPPLIER_RUN_ACTIVE' satisfies MappingErrorCode,
        message:
          'A run of this connection is queued or running. Try again when it has ended.',
      });
    }

    const was = categoryModeOf(row.mode);
    await this.prisma.supplierCategoryMap.update({
      where: { id: row.id },
      data:
        mode === 'MAPPED'
          ? // The owner's collection: the import links to it and never
            // edits it, so no "as last written" hash belongs to it.
            { mode, creator_category_id: target, applied_hash: null }
          : was === 'MAPPED'
            ? // Leaving MAPPED: the row must not keep pointing at the
              // owner's collection, or the import would take it for its own.
              { mode, creator_category_id: null, applied_hash: null }
            : // AUTO <-> IGNORED: the import's own collection (if any) and
              // its hash stay, so switching back resumes where it was.
              { mode },
    });
    const { items } = await this.listOf(storeId, connection);
    const view = items.find((i) => i.id === supplierCatId);
    if (!view) throw this.notFound();
    return view;
  }
}
