import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  FIELD_GROUPS,
  LEDGER_MODEL_STATES,
  SHOP_PRODUCT_STATUSES,
} from '../apply/apply.constants';
import type { FieldGroup, LedgerModelState } from '../apply/apply.constants';
import {
  effectiveModelState,
  readApplied,
  readLocks,
} from '../apply/apply.types';
import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import {
  MODELS_PAGE_LIMIT_DEFAULT,
  MODELS_PAGE_LIMIT_MAX,
  type ModelsQueryDto,
  type SupplierModelsAnswer,
  type SupplierModelView,
} from '../dto/models.dto';
import {
  ACTIVE_RUN_STATUSES,
  MODEL_CODE_MAX,
  SAMPLE_TEXT_MAX,
  type MappingErrorCode,
} from '../supplier-sync.constants';
import { resolveConfig, type ConnectionRow } from '../supplier-sync.views';

/**
 * One ledger model as the models screen needs it. No cost, no price and no
 * supplier address is selected: codes, states and what the import did.
 */
export interface ModelListRow {
  supplier_code: string;
  model_id: string | null;
  origin: string | null;
  /** Model name in the first source language, cut in SQL. */
  name: string | null;
  state: string;
  variant_count: number;
  missing_count: number;
  product_id: string | null;
  applied: unknown;
  locks: unknown;
  last_apply_action: string | null;
  last_apply_run_id: string | null;
  applied_at: Date | null;
  last_seen_at: Date;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `q` as a LIKE prefix: the wildcard characters are taken literally. */
export const likePrefix = (q: string): string =>
  `${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * The state of a model in SQL, the same rule as effectiveModelState
 * (apply/apply.types.ts): an exclusion mark wins over the column, an archive
 * the import holds comes next, else the column. The ledger `state` column
 * alone is not enough: a fetch that sees a model writes 'ACTIVE' again.
 * Names the app's own table only. models/supplier-owner-reads.db.spec.ts
 * compares it with the reader on a real database.
 */
const STATUS_LIST = Prisma.raw(
  // Fixed words of a constant list, never a value of a request.
  SHOP_PRODUCT_STATUSES.map((s) => `'${s}'`).join(', '),
);
const EFFECTIVE_STATE = Prisma.sql`CASE
    WHEN m."state" = 'EXCLUDED'
      OR (m."applied"->'v' = '1'::jsonb
          AND jsonb_typeof(m."applied"->'excluded') = 'object')
      THEN 'EXCLUDED'
    WHEN m."state" = 'ARCHIVED'
      OR (m."applied"->'v' = '1'::jsonb
          AND jsonb_typeof(m."applied" #> '{product,archived,run_id}') = 'string'
          AND (m."applied" #>> '{product,archived,run_id}') <> ''
          AND jsonb_typeof(m."applied" #> '{product,text_lang}') = 'string'
          AND (m."applied" #>> '{product,text_lang}') <> ''
          AND jsonb_typeof(m."applied" #> '{product,status}') = 'string'
          AND (m."applied" #>> '{product,status}') IN (${STATUS_LIST}))
      THEN 'ARCHIVED'
    WHEN m."state" = 'MISSING' THEN 'MISSING'
    ELSE 'ACTIVE'
  END`;

/**
 * The models screen (PHASE2-DESIGN 17): reads of the ledger and the three
 * owner actions on a model. The live API writes only the app's own ledger
 * row here; the one shop read is the status of the products of a page,
 * under the store's own creator. No work at load.
 */
@Injectable()
export class SupplierModelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: SupplierConnectionService,
    private readonly connectors: ConnectorRegistry,
  ) {}

  private notFound(): NotFoundException {
    return new NotFoundException({
      code: 'SUPPLIER_MODEL_NOT_FOUND' satisfies MappingErrorCode,
      message: 'Supplier model not found',
    });
  }

  /** The first source language of the connection (the name shown). */
  private nameLang(row: ConnectionRow): string {
    const connector = this.connectors.find(row.connector_key);
    if (!connector) return '';
    return resolveConfig(row.config, connector.capabilities()).source_langs[0];
  }

  /** Status of the store's own products among `ids`. */
  private async productStatuses(
    storeId: string,
    ids: string[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!ids.length) return out;
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { creator_id: true },
    });
    if (!store) return out;
    const products = await this.prisma.product.findMany({
      where: { id: { in: ids }, creator_id: store.creator_id },
      select: { id: true, status: true },
    });
    for (const p of products) out.set(p.id, p.status);
    return out;
  }

  private toView(
    row: ModelListRow,
    statuses: Map<string, string>,
  ): SupplierModelView {
    const applied = readApplied(row.applied);
    const state = effectiveModelState(row.state, applied);
    const locks = readLocks(row.locks) ?? {};
    return {
      code: row.supplier_code,
      model_id: row.model_id,
      brand: row.origin,
      name: row.name ? row.name.slice(0, SAMPLE_TEXT_MAX) : null,
      state,
      excluded_reason:
        state === 'EXCLUDED' ? (applied?.excluded?.reason ?? 'owner') : null,
      variant_count: row.variant_count,
      missing_count: row.missing_count,
      product_id: row.product_id,
      product_status: row.product_id
        ? (statuses.get(row.product_id) ?? null)
        : null,
      locks: FIELD_GROUPS.filter((g) => locks[g]).map((g) => ({
        field: g,
        at: locks[g]!.at,
      })),
      last_apply_action: row.last_apply_action,
      last_apply_run_id: row.last_apply_run_id,
      applied_at: row.applied_at,
      last_seen_at: row.last_seen_at,
    };
  }

  // -- GET /models -------------------------------------------------------------

  async list(
    storeId: string,
    query: ModelsQueryDto,
  ): Promise<SupplierModelsAnswer> {
    await this.connection.assertIndependent(storeId);
    const page = query.page ?? 1;
    const limit = Math.min(
      MODELS_PAGE_LIMIT_MAX,
      query.limit ?? MODELS_PAGE_LIMIT_DEFAULT,
    );
    const state = query.state?.trim() || null;
    if (
      state !== null &&
      !(LEDGER_MODEL_STATES as readonly string[]).includes(state)
    ) {
      throw new BadRequestException({
        code: 'SUPPLIER_MODELS_QUERY_INVALID',
        message: 'Invalid models filter: state',
        field: 'state',
      });
    }
    const q = query.q?.trim() || null;
    const by_state: Record<string, number> = Object.fromEntries(
      LEDGER_MODEL_STATES.map((s) => [s, 0]),
    );
    const row = await this.connection.findRow(storeId);
    if (!row) return { items: [], total: 0, page, limit, by_state };

    // Every statement names the app's own table and is bounded by the
    // connection and the store.
    const scope = Prisma.sql`m."connection_id" = ${row.id} AND m."store_id" = ${storeId}`;
    const counts = await this.prisma.$queryRaw<{ state: string; n: number }[]>`
      SELECT s."eff" AS "state", count(*)::int AS "n"
        FROM (SELECT ${EFFECTIVE_STATE} AS "eff"
                FROM "SupplierModel" m
               WHERE ${scope}) s
       GROUP BY s."eff"`;
    for (const c of counts) {
      if (c.state in by_state) by_state[c.state] = Number(c.n);
    }

    const search =
      q === null
        ? Prisma.empty
        : Prisma.sql`AND (m."supplier_code" ILIKE ${likePrefix(q)} OR m."model_id" ILIKE ${likePrefix(q)})`;
    const only =
      state === null
        ? Prisma.empty
        : Prisma.sql`AND ${EFFECTIVE_STATE} = ${state}`;
    let total: number;
    if (q === null) {
      total =
        state === null
          ? Object.values(by_state).reduce((a, b) => a + b, 0)
          : by_state[state];
    } else {
      const counted = await this.prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS "n"
          FROM "SupplierModel" m
         WHERE ${scope} ${search} ${only}`;
      total = Number(counted[0]?.n ?? 0);
    }

    const lang = this.nameLang(row);
    const rows =
      total === 0
        ? []
        : await this.prisma.$queryRaw<ModelListRow[]>`
      SELECT m."supplier_code", m."model_id", m."origin",
             left(m."raw" #>> ARRAY['text', ${lang}::text, 'title_src'], ${SAMPLE_TEXT_MAX}::int) AS "name",
             m."state", m."variant_count", m."missing_count", m."product_id",
             m."applied", m."locks", m."last_apply_action",
             m."last_apply_run_id", m."applied_at", m."last_seen_at"
        FROM "SupplierModel" m
       WHERE ${scope} ${search} ${only}
       ORDER BY m."supplier_code" COLLATE "C" ASC
       LIMIT ${limit}::int OFFSET ${(page - 1) * limit}::int`;
    const statuses = await this.productStatuses(
      storeId,
      rows.map((r) => r.product_id).filter((id): id is string => !!id),
    );
    return {
      items: rows.map((r) => this.toView(r, statuses)),
      total,
      page,
      limit,
      by_state,
    };
  }

  // -- Owner actions on one model ----------------------------------------------

  /** The model of the store's connection, with what an action changes. */
  private async load(storeId: string, code: string) {
    await this.connection.assertIndependent(storeId);
    const connection = await this.connection.findRow(storeId);
    if (!connection || !code || code.length > MODEL_CODE_MAX) {
      throw this.notFound();
    }
    const model = await this.prisma.supplierModel.findFirst({
      where: {
        connection_id: connection.id,
        store_id: storeId,
        supplier_code: code,
      },
      select: {
        id: true,
        state: true,
        product_id: true,
        applied: true,
        locks: true,
      },
    });
    if (!model) throw this.notFound();
    return { connection, model };
  }

  /**
   * The import writes `applied` and `locks` of a model while it runs: an
   * owner action in the middle of a run could be overwritten by it, or
   * change a model the run has already planned.
   */
  private async assertNoActiveRun(connectionId: string): Promise<void> {
    const active = await this.prisma.supplierSyncRun.count({
      where: {
        connection_id: connectionId,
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
  }

  /** The stored `applied` as an object that keeps every key it has. */
  private appliedBase(raw: unknown): Record<string, unknown> {
    return isObject(raw) && raw.v === 1 ? { ...raw } : { v: 1, product: null };
  }

  /** The view of one model after an action (one small read). */
  private async view(
    storeId: string,
    connection: ConnectionRow,
    code: string,
  ): Promise<SupplierModelView> {
    const row = await this.prisma.supplierModel.findFirst({
      where: {
        connection_id: connection.id,
        store_id: storeId,
        supplier_code: code,
      },
      select: {
        supplier_code: true,
        model_id: true,
        origin: true,
        raw: true,
        state: true,
        variant_count: true,
        missing_count: true,
        product_id: true,
        applied: true,
        locks: true,
        last_apply_action: true,
        last_apply_run_id: true,
        applied_at: true,
        last_seen_at: true,
      },
    });
    if (!row) throw this.notFound();
    const { raw, ...rest } = row;
    const text = isObject(raw) && isObject(raw.text) ? raw.text : {};
    const entry = text[this.nameLang(connection)];
    const title = isObject(entry) ? entry.title_src : null;
    const statuses = await this.productStatuses(
      storeId,
      row.product_id ? [row.product_id] : [],
    );
    return this.toView(
      { ...rest, name: typeof title === 'string' && title ? title : null },
      statuses,
    );
  }

  /** Leaves the model out of the import. Its product, if any, is not touched. */
  async exclude(storeId: string, code: string): Promise<SupplierModelView> {
    const { connection, model } = await this.load(storeId, code);
    await this.assertNoActiveRun(connection.id);
    const applied = this.appliedBase(model.applied);
    // An existing mark is kept: "its product was deleted" must not turn
    // into the owner's own choice.
    if (!isObject(applied.excluded)) {
      applied.excluded = { reason: 'owner', run_id: null };
    }
    await this.prisma.supplierModel.update({
      where: { id: model.id },
      data: {
        state: 'EXCLUDED' satisfies LedgerModelState,
        applied: applied as Prisma.InputJsonValue,
      },
    });
    return this.view(storeId, connection, code);
  }

  /**
   * Takes the model into the import again. After "its product was deleted"
   * the link to that product is dropped too, so the next run creates a new
   * one ("import again").
   */
  async include(storeId: string, code: string): Promise<SupplierModelView> {
    const { connection, model } = await this.load(storeId, code);
    await this.assertNoActiveRun(connection.id);
    const applied = this.appliedBase(model.applied);
    const mark = isObject(applied.excluded) ? applied.excluded : null;
    if (mark === null && model.state !== 'EXCLUDED') {
      return this.view(storeId, connection, code);
    }
    const deleted = mark?.reason === 'product_deleted';
    applied.excluded = null;
    if (deleted) applied.product = null;
    await this.prisma.supplierModel.update({
      where: { id: model.id },
      data: {
        // Only the mark of this action is undone: a model the supplier no
        // longer lists stays MISSING.
        ...(model.state === 'EXCLUDED'
          ? { state: 'ACTIVE' satisfies LedgerModelState }
          : {}),
        applied: applied as Prisma.InputJsonValue,
        ...(deleted
          ? { product_id: null, applied_hash: null, locks: Prisma.DbNull }
          : {}),
      },
    });
    return this.view(storeId, connection, code);
  }

  /**
   * Releases the lock of one field group ("use the supplier's value
   * again"). The record of what the import last wrote for the group is
   * reset as well, or the next run would find the owner's edit and lock the
   * group again: a text group loses its hash, the status group takes the
   * product's current status as the import's own.
   */
  async unlock(
    storeId: string,
    code: string,
    field: string,
  ): Promise<SupplierModelView> {
    if (!(FIELD_GROUPS as readonly string[]).includes(field)) {
      throw new BadRequestException({
        code: 'SUPPLIER_LOCK_FIELD_INVALID' satisfies MappingErrorCode,
        message: 'Unknown field group',
        field: 'field',
      });
    }
    const group = field as FieldGroup;
    const { connection, model } = await this.load(storeId, code);
    await this.assertNoActiveRun(connection.id);
    const locks = isObject(model.locks) ? { ...model.locks } : {};
    if (!(group in locks)) return this.view(storeId, connection, code);
    delete locks[group];

    const applied = this.appliedBase(model.applied);
    if (isObject(applied.product)) {
      const product = { ...applied.product };
      if (group === 'status') {
        const status = model.product_id
          ? (await this.productStatuses(storeId, [model.product_id])).get(
              model.product_id,
            )
          : undefined;
        if (status) product.status = status;
      } else if (isObject(product.fields)) {
        const fields = { ...product.fields };
        delete fields[group];
        product.fields = fields;
      }
      applied.product = product;
    }
    await this.prisma.supplierModel.update({
      where: { id: model.id },
      data: {
        locks: Object.keys(locks).length
          ? (locks as Prisma.InputJsonValue)
          : Prisma.DbNull,
        ...(model.applied === null
          ? {}
          : { applied: applied as Prisma.InputJsonValue }),
      },
    });
    return this.view(storeId, connection, code);
  }
}
