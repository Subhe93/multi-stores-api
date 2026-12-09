import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  idFallbackSlug,
  slugFromCandidates,
  uniqueProductSlug,
} from '../../../common/slug/wp-slug';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  canonicalJson,
  cutText,
  hasOwn,
  pgSafeJson,
  pgSafeText,
  setOwn,
} from '../connectors/normalize.util';
import {
  BRAND_MAX,
  EXTERNAL_REF_MAX,
  FIELD_GROUPS,
  isPendingCollectionId,
  LAST_APPLY_ACTIONS,
  MAX_VARIANTS_PER_MODEL,
  modelRef,
  MPN_MAX,
  SHOP_PRODUCT_STATUSES,
  TITLE_MAX,
  variantRef,
  type LastApplyAction,
  type ShopProductStatus,
} from './apply.constants';
import {
  ApplyOwnershipError,
  ApplyProductWriter,
  ApplyRunLostError,
  ApplyTxRunner,
  readLocks,
  type ModelLocks,
  type ModelPlan,
  type ModelWriteResult,
  type OptionRename,
  type PlanIssue,
  type ShopProduct,
  type WriteScope,
} from './apply.types';
import { assertOwned, isLockWaitError, TX_PREAMBLE_STATEMENTS } from './tx';

/*
 * Executes the plan of one model (plans/namez-business/PHASE2-DESIGN.md,
 * sections 5 and 6). The only code that writes products and variants for
 * the import.
 *
 * One model = one transaction (through ApplyTxRunner: local lock and
 * statement timeouts, claim check): the shop rows, the ledger columns of the
 * model and of its variants. Nothing is retried here; a failure answers
 * `ok: false` and has written nothing.
 *
 * Rules every statement follows:
 *   - shop tables are written with client calls only, each bounded by the
 *     product id of this model; the product itself by `creator_id` of the
 *     run's store as well;
 *   - the only raw SQL names the project's own ledger table;
 *   - an id the plan names must be one the batch read under the run's
 *     creator (`shop`); collection ids are checked under it inside the
 *     transaction;
 *   - a value a later run rewrites is written only while the stored value is
 *     still the one the plan was made from, so an edit by the owner between
 *     the batch read and this transaction is never overwritten (the model
 *     fails with ApplyStaleError and is planned again by the next run);
 *   - the stock-keeping code and the cost of a product or variant are never
 *     part of a data object: column defaults stay.
 */

/** The plan cannot be executed as it stands (a bug upstream, not bad data). */
export class ApplyPlanError extends Error {
  constructor(readonly reason: string) {
    // A fixed word written by this file: never row data.
    super(`The plan cannot be executed (${reason})`);
    this.name = 'ApplyPlanError';
  }
}

/** A row changed between the batch read and the write: nothing was written. */
export class ApplyStaleError extends Error {
  constructor(readonly reason: string) {
    super(`A row changed since the plan was made (${reason})`);
    this.name = 'ApplyStaleError';
  }
}

/** Keys of an option entry that are indexed by value. */
const VALUE_KEYED = [
  'colorMap',
  'dualColorMap',
  'imageMap',
  'swatchMap',
  'valueMeta',
] as const;

const AMOUNT = /^\d{1,8}(?:\.\d{1,2})?$/;
const ADJUSTMENT = /^-?\d{1,8}(?:\.\d{1,2})?$/;
const MARK_CHUNK = 5_000;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const json = (v: unknown): Prisma.InputJsonValue =>
  pgSafeJson(v) as Prisma.InputJsonValue;

const text = (v: string, max: number): string => cutText(pgSafeText(v), max);
const textOrNull = (v: string | null, max: number): string | null =>
  v === null ? null : text(v, max);

interface Counter {
  n: number;
}

/**
 * The transaction client with every statement counted: a call of a model
 * method (`tx.product.create`) or of a raw method (`tx.$executeRaw`) is one
 * statement. Imported helpers that take the client are counted too.
 */
function counted(
  tx: Prisma.TransactionClient,
  counter: Counter,
): Prisma.TransactionClient {
  const delegates = new Map<PropertyKey, unknown>();
  const wrapFn =
    (owner: object, fn: (...a: unknown[]) => unknown) =>
    (...args: unknown[]): unknown => {
      counter.n += 1;
      return fn.apply(owner, args);
    };
  return new Proxy(tx, {
    get(target, prop) {
      // No receiver: the client's own members are resolved on the client.
      const value: unknown = Reflect.get(target, prop);
      if (typeof prop === 'symbol') return value;
      if (typeof value === 'function') {
        return prop.startsWith('$')
          ? wrapFn(target, value as (...a: unknown[]) => unknown)
          : value;
      }
      if (typeof value !== 'object' || value === null) return value;
      const known = delegates.get(prop);
      if (known) return known;
      const delegate = new Proxy(value, {
        get(d, method) {
          const m: unknown = Reflect.get(d, method);
          return typeof m === 'function' && typeof method === 'string'
            ? wrapFn(d, m as (...a: unknown[]) => unknown)
            : m;
        },
      });
      delegates.set(prop, delegate);
      return delegate;
    },
  });
}

/** A short name of a failure: class and code, never a message. */
function errorName(err: unknown): string {
  let name = 'UnknownError';
  if (err instanceof ApplyPlanError || err instanceof ApplyStaleError) {
    name = `${err.name}:${err.reason}`;
  } else if (err instanceof Prisma.PrismaClientKnownRequestError) {
    name = `${err.name}:${err.code}`;
  } else if (err instanceof Error) {
    name = err.name || err.constructor.name;
  }
  return name.replace(/[^A-Za-z0-9_:.]/g, '').slice(0, 80) || 'UnknownError';
}

const isStatus = (v: unknown): v is ShopProductStatus =>
  typeof v === 'string' &&
  (SHOP_PRODUCT_STATUSES as readonly string[]).includes(v);

/** What a plan may ask for, checked before a transaction is opened. */
function checkPlan(
  scope: WriteScope,
  plan: ModelPlan,
  shop: ShopProduct | null,
): void {
  if (!plan.write) throw new ApplyPlanError('not_writable');
  // Publishing needs the redirect release of the dashboard's publish; this
  // writer has no such port in phase 2, where no model can be ready.
  if (plan.publish) throw new ApplyPlanError('publish_not_supported');

  const creating = plan.action === 'CREATE';
  if (creating) {
    if (!plan.product?.create || !plan.text?.create) {
      throw new ApplyPlanError('create_incomplete');
    }
    if (shop !== null || plan.product_id !== null) {
      throw new ApplyPlanError('create_over_existing');
    }
    if (plan.product.set || plan.text.set || plan.option_renames?.length) {
      throw new ApplyPlanError('create_with_update');
    }
    const c = plan.product.create;
    if (c.external_ref !== modelRef(scope.connector_key, plan.supplier_code)) {
      throw new ApplyPlanError('model_reference');
    }
    if (c.external_ref.length > EXTERNAL_REF_MAX) {
      throw new ApplyPlanError('model_reference_length');
    }
    if (!AMOUNT.test(c.base_price)) throw new ApplyPlanError('amount');
    if (plan.text.create.locale !== scope.primary_locale) {
      throw new ApplyPlanError('text_locale');
    }
    if (!pgSafeText(plan.text.create.title).trim()) {
      throw new ApplyPlanError('title_empty');
    }
    if (
      c.primary_creator_category_id !== null &&
      !plan.links.add.includes(c.primary_creator_category_id)
    ) {
      throw new ApplyPlanError('primary_collection_not_linked');
    }
    if (
      plan.variants.activate.length ||
      plan.variants.deactivate.length ||
      plan.variants.relink.length ||
      plan.links.remove.length ||
      plan.images?.remove_ids.length
    ) {
      throw new ApplyPlanError('create_names_existing_rows');
    }
  } else {
    if (plan.product?.create) throw new ApplyPlanError('create_in_update');
    const shopWrites =
      !!plan.product?.set ||
      !!plan.text ||
      plan.variants.create.length > 0 ||
      plan.variants.activate.length > 0 ||
      plan.variants.deactivate.length > 0 ||
      plan.variants.relink.length > 0 ||
      plan.option_config !== undefined ||
      !!plan.option_renames?.length ||
      !!plan.images ||
      plan.links.add.length > 0 ||
      plan.links.remove.length > 0;
    if (plan.product_id === null) {
      // A ledger-only plan (an exclusion, for example).
      if (shopWrites) throw new ApplyPlanError('write_without_product');
    } else {
      if (shop === null || shop.id !== plan.product_id) {
        throw new ApplyOwnershipError('product');
      }
      if (plan.text?.set && !shop.translation) {
        throw new ApplyPlanError('text_set_without_translation');
      }
      if (plan.text?.create && shop.translation) {
        throw new ApplyPlanError('text_create_over_existing');
      }
      if (plan.text?.create && plan.text.create.locale !== scope.primary_locale)
        throw new ApplyPlanError('text_locale');
    }
    const set = plan.product?.set;
    if (set?.status !== undefined && !isStatus(set.status)) {
      throw new ApplyPlanError('status');
    }
    // Going live is the publish pass; only a restore may put back a status
    // the product had before the import archived it.
    if (
      set?.status === 'PUBLISHED' &&
      shop?.status !== 'PUBLISHED' &&
      plan.action !== 'RESTORE'
    ) {
      throw new ApplyPlanError('publish_not_supported');
    }
  }

  if (plan.variants.create.length > MAX_VARIANTS_PER_MODEL) {
    throw new ApplyPlanError('too_many_variants');
  }
  const skus = new Set<string>();
  for (const v of plan.variants.create) {
    if (v.external_ref !== variantRef(scope.connector_key, v.supplier_sku)) {
      throw new ApplyPlanError('variant_reference');
    }
    if (v.external_ref.length > EXTERNAL_REF_MAX) {
      throw new ApplyPlanError('variant_reference_length');
    }
    if (skus.has(v.supplier_sku)) throw new ApplyPlanError('variant_twice');
    skus.add(v.supplier_sku);
    if (!ADJUSTMENT.test(v.price_adjustment)) {
      throw new ApplyPlanError('amount');
    }
    if (!isObject(v.options)) throw new ApplyPlanError('variant_options');
  }

  // Every existing row the plan names was read under the run's creator.
  assertOwned(
    'product variant',
    new Set((shop?.variants ?? []).map((v) => v.id)),
    [
      ...plan.variants.activate,
      ...plan.variants.deactivate,
      ...plan.variants.relink,
    ].map((v) => v.variant_id),
  );
  assertOwned(
    'product image',
    new Set((shop?.images ?? []).map((i) => i.id)),
    plan.images?.remove_ids ?? [],
  );
  for (const id of [...plan.links.add, ...plan.links.remove]) {
    if (typeof id !== 'string' || !id || isPendingCollectionId(id)) {
      throw new ApplyPlanError('collection_id');
    }
  }
  for (const image of plan.images?.create ?? []) {
    if (!/^https:\/\//i.test(image.url)) throw new ApplyPlanError('image_url');
  }
}

interface WriteOutcome {
  product_id: string | null;
  status: ShopProductStatus | null;
  shop_wrote: boolean;
  issues: PlanIssue[];
}

@Injectable()
export class ProductWriter extends ApplyProductWriter {
  constructor(
    private readonly prisma: PrismaService,
    private readonly txRunner: ApplyTxRunner,
  ) {
    super();
  }

  async execute(
    scope: WriteScope,
    plan: ModelPlan,
    shop: ShopProduct | null,
  ): Promise<ModelWriteResult> {
    const started = Date.now();
    const counter: Counter = { n: 0 };
    try {
      checkPlan(scope, plan, shop);
      const out = await this.txRunner.run(scope, (tx) =>
        this.write(counted(tx, counter), scope, plan, shop),
      );
      const was_listed = shop?.status === 'PUBLISHED';
      const is_listed = out.status === 'PUBLISHED';
      return {
        ok: true,
        supplier_code: plan.supplier_code,
        action: plan.action,
        product_id: out.product_id,
        was_listed,
        is_listed,
        public_changed: out.shop_wrote && (was_listed || is_listed),
        statements: counter.n + TX_PREAMBLE_STATEMENTS,
        ms: Date.now() - started,
        issues: out.issues,
      };
    } catch (err) {
      if (err instanceof ApplyRunLostError) throw err;
      return {
        ok: false,
        supplier_code: plan.supplier_code,
        code: isLockWaitError(err) ? 'WRITE_LOCK_TIMEOUT' : 'WRITE_FAILED',
        error_name: errorName(err),
        ms: Date.now() - started,
      };
    }
  }

  async markOutcomes(
    scope: WriteScope,
    outcomes: { supplier_code: string; action: LastApplyAction }[],
  ): Promise<void> {
    const byAction = new Map<LastApplyAction, Set<string>>();
    for (const o of outcomes) {
      if (!(LAST_APPLY_ACTIONS as readonly string[]).includes(o.action)) {
        continue;
      }
      const codes = byAction.get(o.action) ?? new Set<string>();
      codes.add(o.supplier_code);
      byAction.set(o.action, codes);
    }
    const now = new Date();
    for (const [action, codeSet] of byAction) {
      const codes = [...codeSet];
      // An action this run already recorded stays (a resumed run must not
      // turn CREATE into UNCHANGED); only a failure replaces it.
      const keep =
        action === 'ERROR'
          ? Prisma.empty
          : Prisma.sql`AND m."last_apply_run_id" IS DISTINCT FROM ${scope.run_id}`;
      for (let i = 0; i < codes.length; i += MARK_CHUNK) {
        // One statement on the import's own tables. The claim is part of
        // it: a runner that lost the run marks nothing.
        await this.prisma.$executeRaw`
          UPDATE "SupplierModel" AS m
          SET "last_apply_run_id" = ${scope.run_id},
              "last_apply_action" = ${action},
              "updated_at" = ${now}
          WHERE m."connection_id" = ${scope.connection_id}
            AND m."supplier_code" IN (${Prisma.join(codes.slice(i, i + MARK_CHUNK))})
            AND EXISTS (
              SELECT 1 FROM "SupplierSyncRun" AS r
              WHERE r."id" = ${scope.run_id}
                AND r."connection_id" = ${scope.connection_id}
                AND r."status" = 'RUNNING'
                AND r."claimed_by" = ${scope.owner})
            ${keep}`;
      }
    }
  }

  async renameOptionValues(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    productId: string,
    rename: OptionRename,
  ): Promise<{ variants: number }> {
    return this.rename(tx, scope, productId, rename, undefined);
  }

  /**
   * The rename proper. `expect` is the option config the plan was made
   * from: when the stored one differs, the owner saved the product in
   * between and nothing is written.
   */
  private async rename(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    productId: string,
    rename: OptionRename,
    expect: { config: unknown } | undefined,
  ): Promise<{ variants: number }> {
    const row = await tx.product.findFirst({
      where: { id: productId, creator_id: scope.creator_id },
      select: { id: true, variant_option_config: true },
    });
    if (!row) throw new ApplyOwnershipError('product');
    if (
      expect &&
      canonicalJson(row.variant_option_config) !== canonicalJson(expect.config)
    ) {
      throw new ApplyStaleError('option_config');
    }

    const from = rename.option;
    const to = pgSafeText(rename.option_to ?? rename.option);
    if (!from || !to) throw new ApplyPlanError('rename_option_name');
    const map = new Map<string, string>();
    for (const [oldValue, newValue] of Object.entries(rename.map ?? {})) {
      if (typeof newValue !== 'string') continue;
      const next = pgSafeText(newValue);
      if (!next) throw new ApplyPlanError('rename_value_empty');
      if (next !== oldValue) map.set(oldValue, next);
    }
    if (!map.size && to === from) return { variants: 0 };
    const renamed = (v: unknown): unknown =>
      typeof v === 'string' && map.has(v) ? map.get(v) : v;

    // 1. The option config: the name, the value list and every value-keyed map.
    const config: unknown = row.variant_option_config;
    if (Array.isArray(config)) {
      const entries = config as unknown[];
      if (
        to !== from &&
        entries.some((e) => isObject(e) && e.name === to) &&
        entries.some((e) => isObject(e) && e.name === from)
      ) {
        throw new ApplyPlanError('rename_option_collision');
      }
      let changed = false;
      const next = entries.map((entry) => {
        if (!isObject(entry) || entry.name !== from) return entry;
        changed = true;
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(entry)) {
          if (key === 'name') {
            setOwn(out, key, to);
          } else if (key === 'values' && Array.isArray(value)) {
            const values = (value as unknown[]).map(renamed);
            if (new Set(values).size !== values.length) {
              throw new ApplyPlanError('rename_value_collision');
            }
            setOwn(out, key, values);
          } else if (
            (VALUE_KEYED as readonly string[]).includes(key) &&
            isObject(value)
          ) {
            const rekeyed: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(value)) {
              const nk = map.get(k) ?? k;
              if (hasOwn(rekeyed, nk)) {
                throw new ApplyPlanError('rename_value_collision');
              }
              setOwn(rekeyed, nk, v);
            }
            setOwn(out, key, rekeyed);
          } else {
            setOwn(out, key, value);
          }
        }
        return out;
      });
      if (changed) {
        const res = await tx.product.updateMany({
          where: { id: productId, creator_id: scope.creator_id },
          data: { variant_option_config: json(next) },
        });
        if (res.count !== 1) throw new ApplyStaleError('product');
      }
    }

    // 2. The variants. The other option of a variant differs from row to
    // row, so the new `options` object is written per variant (a client call
    // cannot rewrite one key of a JSON column for a set of rows, and raw SQL
    // on a shop table is not allowed here).
    const variants = await tx.productVariant.findMany({
      where: { product_id: productId },
      select: { id: true, options: true },
      orderBy: { id: 'asc' },
    });
    let written = 0;
    for (const v of variants) {
      const options: unknown = v.options;
      if (!isObject(options) || !hasOwn(options, from)) continue;
      const value = options[from];
      const nextValue = renamed(value);
      if (to === from && nextValue === value) continue;
      if (to !== from && hasOwn(options, to)) {
        throw new ApplyPlanError('rename_option_collision');
      }
      const out: Record<string, unknown> = {};
      for (const [key, current] of Object.entries(options)) {
        if (key === from) setOwn(out, to, nextValue);
        else setOwn(out, key, current);
      }
      const res = await tx.productVariant.updateMany({
        where: { id: v.id, product_id: productId },
        data: { options: json(out) },
      });
      if (res.count !== 1) throw new ApplyStaleError('variant');
      written += 1;
    }
    return { variants: written };
  }

  /** The statements of one model, inside the caller's transaction. */
  private async write(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    plan: ModelPlan,
    shop: ShopProduct | null,
  ): Promise<WriteOutcome> {
    const now = new Date();
    const issues: PlanIssue[] = [];
    let shopWrote = false;
    let productId: string | null = plan.product_id;
    let status: ShopProductStatus | null = shop?.status ?? null;

    // Collections the plan links or names as primary must be the creator's.
    const create = plan.product?.create;
    const collectionIds = [
      ...new Set([
        ...plan.links.add,
        ...(create?.primary_creator_category_id
          ? [create.primary_creator_category_id]
          : []),
      ]),
    ];
    if (collectionIds.length) {
      const found = await tx.creatorCategory.findMany({
        where: { creator_id: scope.creator_id, id: { in: collectionIds } },
        select: { id: true },
      });
      assertOwned('collection', new Set(found.map((c) => c.id)), collectionIds);
    }

    if (create && plan.text?.create) {
      // -- First import: product, text ----------------------------------------
      const id = randomUUID();
      productId = id;
      const slug = await this.freeSlug(tx, scope, plan, id, null, issues);
      await tx.product.create({
        data: {
          id,
          creator_id: scope.creator_id,
          external_ref: create.external_ref,
          category_id: create.category_id,
          product_type: 'TRADITIONAL',
          base_price: create.base_price,
          track_inventory: true,
          brand: textOrNull(create.brand, BRAND_MAX),
          mpn: textOrNull(create.mpn, MPN_MAX),
          variant_option_config: json(create.variant_option_config),
          status: 'DRAFT',
          primary_creator_category_id: create.primary_creator_category_id,
        },
        select: { id: true },
      });
      await tx.productTranslation.create({
        data: {
          product_id: id,
          locale: plan.text.create.locale,
          title: text(plan.text.create.title, TITLE_MAX),
          description: pgSafeText(plan.text.create.description),
          slug,
        },
        select: { id: true },
      });
      status = 'DRAFT';
      shopWrote = true;
    } else if (productId !== null && shop !== null) {
      // -- Later run: renames first, then the managed columns -----------------
      const renames = plan.option_renames ?? [];
      for (const [i, rename] of renames.entries()) {
        const res = await this.rename(
          tx,
          scope,
          productId,
          rename,
          i === 0 ? { config: shop.variant_option_config } : undefined,
        );
        if (res.variants > 0) shopWrote = true;
      }
      if (renames.length) shopWrote = true;

      const set = plan.product?.set;
      const data: Prisma.ProductUpdateManyMutationInput = {};
      const where: Prisma.ProductWhereInput = {
        id: productId,
        creator_id: scope.creator_id,
      };
      if (set?.brand !== undefined) {
        data.brand = textOrNull(set.brand, BRAND_MAX);
        where.brand = shop.brand;
      }
      if (set?.mpn !== undefined) {
        data.mpn = textOrNull(set.mpn, MPN_MAX);
        where.mpn = shop.mpn;
      }
      if (set?.status !== undefined) {
        data.status = set.status;
        where.status = shop.status;
        status = set.status;
      }
      if (plan.option_config !== undefined) {
        data.variant_option_config = json(plan.option_config);
        // After a rename of this transaction the row is already locked and
        // was compared with the plan's base inside the rename.
        if (!renames.length) {
          where.variant_option_config = {
            equals:
              shop.variant_option_config === null ||
              shop.variant_option_config === undefined
                ? Prisma.AnyNull
                : (shop.variant_option_config as Prisma.InputJsonValue),
          };
        }
      }
      if (Object.keys(data).length) {
        const res = await tx.product.updateMany({ where, data });
        if (res.count !== 1) throw new ApplyStaleError('product');
        shopWrote = true;
      }

      if (plan.text?.create) {
        const slug = await this.freeSlug(
          tx,
          scope,
          plan,
          productId,
          productId,
          issues,
        );
        await tx.productTranslation.create({
          data: {
            product_id: productId,
            locale: plan.text.create.locale,
            title: text(plan.text.create.title, TITLE_MAX),
            description: pgSafeText(plan.text.create.description),
            slug,
          },
          select: { id: true },
        });
        shopWrote = true;
      } else if (plan.text?.set && shop.translation) {
        const tSet = plan.text.set;
        const tData: Prisma.ProductTranslationUpdateManyMutationInput = {};
        const tWhere: Prisma.ProductTranslationWhereInput = {
          product_id: productId,
          locale: scope.primary_locale,
        };
        if (tSet.title !== undefined) {
          const title = text(tSet.title, TITLE_MAX);
          if (!title.trim()) throw new ApplyPlanError('title_empty');
          tData.title = title;
          tWhere.title = shop.translation.title;
        }
        if (tSet.description !== undefined) {
          tData.description = pgSafeText(tSet.description);
          tWhere.description = shop.translation.description;
        }
        if (Object.keys(tData).length) {
          const res = await tx.productTranslation.updateMany({
            where: tWhere,
            data: tData,
          });
          if (res.count !== 1) throw new ApplyStaleError('text');
          shopWrote = true;
        }
      }
    }

    // -- Variants -------------------------------------------------------------
    // Ledger rows to repair: item code -> shop variant and the mark that
    // says who set it inactive (null = leave the mark as it is).
    const ledgerVariants: {
      sku: string;
      variant_id: string;
      sync_deactivated: boolean | null;
    }[] = [];
    if (productId !== null) {
      const pid = productId;
      if (plan.variants.create.length) {
        const rows = plan.variants.create.map((v) => ({
          id: randomUUID(),
          product_id: pid,
          external_ref: v.external_ref,
          options: json(v.options),
          price_adjustment: v.price_adjustment,
          is_active: v.is_active,
        }));
        await tx.productVariant.createMany({ data: rows });
        for (const [i, v] of plan.variants.create.entries()) {
          ledgerVariants.push({
            sku: v.supplier_sku,
            variant_id: rows[i].id,
            sync_deactivated: v.sync_deactivated,
          });
        }
        shopWrote = true;
      }
      for (const [list, active] of [
        [plan.variants.activate, true],
        [plan.variants.deactivate, false],
      ] as const) {
        if (!list.length) continue;
        await tx.productVariant.updateMany({
          where: { product_id: pid, id: { in: list.map((v) => v.variant_id) } },
          data: { is_active: active },
        });
        for (const v of list) {
          ledgerVariants.push({
            sku: v.supplier_sku,
            variant_id: v.variant_id,
            sync_deactivated: !active,
          });
        }
        shopWrote = true;
      }
      for (const v of plan.variants.relink) {
        ledgerVariants.push({
          sku: v.supplier_sku,
          variant_id: v.variant_id,
          sync_deactivated: null,
        });
      }

      // -- Images (pilot mode only) -------------------------------------------
      if (plan.images?.remove_ids.length) {
        await tx.productImage.deleteMany({
          where: { product_id: pid, id: { in: plan.images.remove_ids } },
        });
        shopWrote = true;
      }
      if (plan.images?.create.length) {
        await tx.productImage.createMany({
          data: plan.images.create.map((i) => ({
            product_id: pid,
            url: pgSafeText(i.url),
            sort_order: i.sort_order,
            is_featured: i.is_featured,
          })),
        });
        shopWrote = true;
      }

      // -- Collection links ---------------------------------------------------
      if (plan.links.remove.length) {
        await tx.productCreatorCategory.deleteMany({
          where: {
            product_id: pid,
            creator_category_id: { in: plan.links.remove },
          },
        });
        shopWrote = true;
      }
      if (plan.links.add.length) {
        await tx.productCreatorCategory.createMany({
          data: [...new Set(plan.links.add)].map((id) => ({
            product_id: pid,
            creator_category_id: id,
          })),
          skipDuplicates: true,
        });
        shopWrote = true;
      }
    }

    // -- Ledger: the variants (own table, one set-based statement) ------------
    if (ledgerVariants.length) {
      const values = ledgerVariants.map(
        (v) =>
          Prisma.sql`(${v.sku}::text, ${v.variant_id}::text, ${v.sync_deactivated}::boolean)`,
      );
      await tx.$executeRaw`
        UPDATE "SupplierVariant" AS v
        SET "variant_id" = d."variant_id",
            "sync_deactivated" = COALESCE(d."sync_deactivated", v."sync_deactivated"),
            "updated_at" = ${now}
        FROM (VALUES ${Prisma.join(values)})
          AS d("supplier_sku", "variant_id", "sync_deactivated")
        WHERE v."connection_id" = ${scope.connection_id}
          AND v."supplier_sku" = d."supplier_sku"`;
    }

    // -- Ledger: the model ----------------------------------------------------
    const ledger = plan.ledger;
    const data: Prisma.SupplierModelUpdateManyMutationInput = {
      last_apply_run_id: scope.run_id,
      last_apply_action: plan.action,
    };
    if (productId !== null) data.product_id = productId;
    if (ledger.state !== undefined) data.state = ledger.state;
    if (ledger.applied !== undefined) data.applied = json(ledger.applied);
    if (ledger.applied_hash !== undefined) {
      data.applied_hash = ledger.applied_hash;
    }
    if (shopWrote || ledger.applied !== undefined) data.applied_at = now;
    const locksNew = plan.locks_new.filter((g) =>
      (FIELD_GROUPS as readonly string[]).includes(g),
    );
    const locksClear = ledger.locks_clear ?? [];
    if (locksNew.length || locksClear.length) {
      const row = await tx.supplierModel.findUnique({
        where: {
          connection_id_supplier_code: {
            connection_id: scope.connection_id,
            supplier_code: plan.supplier_code,
          },
        },
        select: { locks: true },
      });
      const locks: ModelLocks = { ...(readLocks(row?.locks) ?? {}) };
      for (const group of locksClear) delete locks[group];
      const at = now.toISOString();
      for (const group of locksNew) {
        // A lock already recorded keeps the time it was first seen.
        if (!locks[group]) locks[group] = { at, run_id: scope.run_id };
      }
      data.locks = Object.keys(locks).length ? json(locks) : Prisma.DbNull;
    }
    const res = await tx.supplierModel.updateMany({
      where: {
        connection_id: scope.connection_id,
        supplier_code: plan.supplier_code,
      },
      data,
    });
    if (res.count !== 1) throw new ApplyStaleError('ledger_model');

    return {
      product_id: productId,
      status,
      shop_wrote: shopWrote,
      issues,
    };
  }

  /**
   * The slug of a new translation: the plan's base, cleaned by the
   * platform's own rule, then made unique among the creator's products.
   * Fixed from here on: no later run rewrites it.
   */
  private async freeSlug(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    plan: ModelPlan,
    idForFallback: string,
    excludeProductId: string | null,
    issues: PlanIssue[],
  ): Promise<string> {
    const wanted = plan.text?.create?.slug_base ?? '';
    const base =
      slugFromCandidates([pgSafeText(wanted)], scope.primary_locale) ||
      idFallbackSlug('product', idForFallback);
    const slug = await uniqueProductSlug(
      tx,
      { creatorId: scope.creator_id },
      base,
      { productId: excludeProductId },
    );
    if (slug !== base) {
      issues.push({
        level: 'INFO',
        code: 'SLUG_COLLISION',
        ref: plan.supplier_code,
        field: 'slug',
        message: 'The slug was taken; a numbered one was used',
      });
    }
    return slug;
  }
}
