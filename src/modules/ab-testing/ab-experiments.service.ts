import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { Injectable } from '@nestjs/common';
import { AbExperimentStatus, Prisma, StoreType } from '@prisma/client';
import {
  AB_CODE_MAX_BYTES,
  AB_MAX_PRODUCTS,
  abUtf8Bytes,
  validateAbCode,
} from '@multi-stores/core/ab-testing';
import { PrismaService } from '../../prisma/prisma.service';
import { RevalidationService } from '../../common/revalidation/revalidation.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { loadPublicHost } from '../stores/storefront-hosts';
import {
  SecurityAuditService,
  type SecurityAction,
} from '../security/security-audit.service';
import type { RequestMeta } from '../security/request-meta';
import { resolveProductTargetBySlug } from '../storefront/storefront.service';
import { AbExperimentCache } from './ab-experiment-cache';
import {
  AB_APP_KEY,
  AB_NAME_MAX,
  AB_NOTES_MAX,
  abErrors,
} from './ab-testing.constants';
import { normalizeAbTestingSettings } from './ab-testing-settings';
import {
  abDaysRunning,
  type AbActor,
  type AbExperimentDetail,
  type AbExperimentSummary,
  type AbExperimentsPage,
  type AbOwnerAccess,
  type AbOwnerScope,
  type AbProductRef,
  type AbProductTarget,
  type AbStorefrontPayload,
} from './ab-testing.types';
import type {
  AbProductPickerQueryDto,
  AbProductRefDto,
  AdminAbExperimentsQueryDto,
  CreateAbExperimentDto,
  OwnerAbExperimentsQueryDto,
  UpdateAbExperimentDto,
} from './dto/experiment.dto';

const translationSelect = {
  locale: true,
  title: true,
  slug: true,
} as const;

const productRefSelect = {
  id: true,
  status: true,
  translations: { select: translationSelect },
  images: {
    select: { url: true },
    orderBy: [{ is_featured: 'desc' }, { sort_order: 'asc' }],
    take: 1,
  },
} satisfies Prisma.ProductSelect;

const customProductRefSelect = {
  id: true,
  status: true,
  translations: { select: translationSelect },
  mockup_images: {
    select: { url: true },
    orderBy: { sort_order: 'asc' },
    take: 1,
  },
  product: {
    select: {
      translations: { select: translationSelect },
      images: {
        select: { url: true },
        orderBy: [{ is_featured: 'desc' }, { sort_order: 'asc' }],
        take: 1,
      },
    },
  },
} satisfies Prisma.CustomProductSelect;

type ProductRefRow = Prisma.ProductGetPayload<{
  select: typeof productRefSelect;
}>;
type CustomProductRefRow = Prisma.CustomProductGetPayload<{
  select: typeof customProductRefSelect;
}>;

const summarySelect = {
  id: true,
  store_id: true,
  name: true,
  status: true,
  split_b: true,
  goal: true,
  started_at: true,
  paused_at: true,
  ended_at: true,
  created_at: true,
  updated_at: true,
  store: { select: { name: true, slug: true } },
  _count: { select: { products: true } },
} satisfies Prisma.AbExperimentSelect;

type SummaryRow = Prisma.AbExperimentGetPayload<{
  select: typeof summarySelect;
}>;

const detailSelect = {
  ...summarySelect,
  notes: true,
  css: true,
  js: true,
  targets: true,
  code_changed_at: true,
  ended_by_role: true,
  preview_token: true,
  store: {
    select: {
      name: true,
      slug: true,
      custom_domain: true,
      creator_id: true,
      language_config: { select: { primary_locale: true } },
    },
  },
  products: {
    select: {
      id: true,
      product_id: true,
      custom_product_id: true,
      product: { select: productRefSelect },
      custom_product: { select: customProductRefSelect },
    },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.AbExperimentSelect;

type DetailRow = Prisma.AbExperimentGetPayload<{ select: typeof detailSelect }>;

const storeSelect = {
  id: true,
  name: true,
  slug: true,
  custom_domain: true,
  creator_id: true,
  store_type: true,
} satisfies Prisma.StoreSelect;

type StoreRow = Prisma.StoreGetPayload<{ select: typeof storeSelect }>;

const PREVIEW_TOKEN_RE = /^[0-9a-f]{64}$/;

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

function newToken(): string {
  return randomBytes(32).toString('hex');
}

function sha12(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

function pick<T extends { locale: string }>(
  rows: readonly T[],
  locale: string,
): T | undefined {
  return rows.find((r) => r.locale === locale) ?? rows[0];
}

function productRef(row: ProductRefRow, locale: string): AbProductRef {
  const t = pick(row.translations, locale);
  return {
    kind: 'product',
    id: row.id,
    title: t?.title ?? '',
    slug: t?.slug ?? null,
    image_url: row.images[0]?.url ?? null,
    status: row.status,
  };
}

function customProductRef(
  row: CustomProductRefRow,
  locale: string,
): AbProductRef {
  const t =
    pick(row.translations, locale) ?? pick(row.product.translations, locale);
  return {
    kind: 'custom_product',
    id: row.id,
    title: t?.title ?? '',
    slug: t?.slug ?? null,
    image_url: row.mockup_images[0]?.url ?? row.product.images[0]?.url ?? null,
    status: row.status,
  };
}

function targetKey(t: AbProductTarget): string {
  return `${t.kind}:${t.id}`;
}

/**
 * A/B experiments (M181): authoring, the owner views and the public payload
 * of a product page. A platform admin authors on any store; since M181b the
 * owner of an INDEPENDENT store authors on their own store through the same
 * methods, narrowed by an `AbOwnerScope` (AbOwnerService builds it). The
 * owner of a MARKETPLACE store keeps the read-only view with its Stop action.
 *
 * Status machine: DRAFT -> RUNNING <-> PAUSED -> ENDED (RUNNING -> ENDED too).
 * Every status change is a guarded `updateMany` on the status it starts from,
 * so two concurrent requests cannot both win. "One RUNNING / PAUSED
 * experiment per product" is enforced by the partial unique indexes on
 * `AbExperimentProduct.active` (see prisma/RAW-SQL.md); the pre-check here
 * only produces the friendlier answer.
 */
@Injectable()
export class AbExperimentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storeApps: StoreAppsService,
    private readonly revalidation: RevalidationService,
    private readonly audit: SecurityAuditService,
    private readonly cache: AbExperimentCache,
  ) {}

  /** Overridable clock (specs). */
  protected now(): Date {
    return new Date();
  }

  // -- Admin: list / read ----------------------------------------------------

  async adminList(
    query: AdminAbExperimentsQueryDto,
  ): Promise<AbExperimentsPage> {
    const search = query.search?.trim();
    return this.list(
      {
        ...(query.store_id ? { store_id: query.store_id } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(search
          ? { name: { contains: search, mode: 'insensitive' as const } }
          : {}),
      },
      query.page ?? 1,
      query.limit ?? 20,
    );
  }

  async adminGet(id: string): Promise<AbExperimentDetail> {
    return this.toDetail(await this.loadDetail(id), true);
  }

  // -- Admin: create / update ------------------------------------------------

  async create(
    actor: AbActor,
    dto: CreateAbExperimentDto,
    meta?: RequestMeta,
    scope?: AbOwnerScope,
  ): Promise<AbExperimentDetail> {
    // An owner's store comes from the session, never from the body.
    const store = await this.storeById(scope?.storeId ?? dto.store_id);
    await this.assertAvailable(store.id);
    const name = this.cleanName(dto.name);
    const notes = this.cleanNotes(dto.notes);
    const split = this.cleanSplit(dto.split_b ?? 50);
    const code = this.checkCode(dto.css ?? '', dto.js ?? '');
    const products = await this.resolveProducts(store, dto.products ?? []);
    if (code.js) await scope?.confirm?.('js');

    const created = await this.prisma.abExperiment.create({
      data: {
        store_id: store.id,
        name,
        notes,
        split_b: split,
        css: code.css,
        js: code.js,
        targets: code.targets,
        preview_token: newToken(),
        visitor_salt: newToken(),
        created_by: actor.id,
        updated_by: actor.id,
        products: {
          create: products.map((p) => this.productRowData(store.id, p)),
        },
      },
      select: { id: true, name: true },
    });
    await this.record(actor, 'ab_experiment.created', store.id, created, meta);
    if (code.css || code.js) {
      await this.record(
        actor,
        'ab_experiment.code_saved',
        store.id,
        created,
        meta,
        this.codeFields(code, { css: !!code.css, js: !!code.js }),
      );
    }
    return this.adminGet(created.id);
  }

  async update(
    actor: AbActor,
    id: string,
    dto: UpdateAbExperimentDto,
    meta?: RequestMeta,
    scope?: AbOwnerScope,
  ): Promise<AbExperimentDetail> {
    const exp = await this.loadDetail(id, scope);
    const status = exp.status;
    const codeEditable =
      status === AbExperimentStatus.DRAFT ||
      status === AbExperimentStatus.PAUSED;
    const data: Prisma.AbExperimentUpdateManyMutationInput = {};
    const changed: string[] = [];
    let newName = exp.name;
    const forbid = (field: string) => abErrors.statusForbidsEdit(status, field);

    if (dto.name !== undefined) {
      const name = this.cleanName(dto.name);
      if (name !== exp.name) {
        if (status === AbExperimentStatus.ENDED) throw forbid('name');
        data.name = name;
        newName = name;
        changed.push('name');
      }
    }
    if (dto.notes !== undefined) {
      const notes = this.cleanNotes(dto.notes);
      if (notes !== exp.notes) {
        if (status === AbExperimentStatus.ENDED) throw forbid('notes');
        data.notes = notes;
        changed.push('notes');
      }
    }
    // A field sent with its stored value is not a change: a form that posts
    // everything while RUNNING is not refused for it.
    let behaviourChanged = false;
    if (dto.split_b !== undefined) {
      const split = this.cleanSplit(dto.split_b);
      if (split !== exp.split_b) {
        if (!codeEditable) throw forbid('split_b');
        data.split_b = split;
        changed.push('split_b');
        behaviourChanged = true;
      }
    }
    let codeChange: { css: boolean; js: boolean } | null = null;
    let code: ReturnType<AbExperimentsService['checkCode']> | null = null;
    if (dto.css !== undefined || dto.js !== undefined) {
      code = this.checkCode(dto.css ?? exp.css, dto.js ?? exp.js);
      const cssChanged = code.css !== exp.css;
      const jsChanged = code.js !== exp.js;
      if (cssChanged || jsChanged) {
        if (!codeEditable) throw forbid(cssChanged ? 'css' : 'js');
        if (cssChanged) data.css = code.css;
        if (jsChanged) data.js = code.js;
        data.targets = code.targets;
        codeChange = { css: cssChanged, js: jsChanged };
        behaviourChanged = true;
      }
    }
    let productsDiff: { add: AbProductTarget[]; removeIds: string[] } | null =
      null;
    if (dto.products !== undefined) {
      const store = await this.storeById(exp.store_id);
      const next = await this.resolveProducts(store, dto.products);
      const current = new Map(
        exp.products.map((row) => [
          targetKey(
            row.product_id
              ? { kind: 'product', id: row.product_id }
              : { kind: 'custom_product', id: row.custom_product_id ?? '' },
          ),
          row.id,
        ]),
      );
      const nextKeys = new Set(next.map(targetKey));
      const add = next.filter((p) => !current.has(targetKey(p)));
      const removeIds = [...current.entries()]
        .filter(([key]) => !nextKeys.has(key))
        .map(([, rowId]) => rowId);
      if (add.length || removeIds.length) {
        if (!codeEditable) throw forbid('products');
        if (status === AbExperimentStatus.PAUSED && next.length === 0) {
          throw abErrors.noProducts();
        }
        productsDiff = { add, removeIds };
        changed.push('products');
        behaviourChanged = true;
      }
    }

    if (!changed.length && !codeChange) return this.toDetail(exp, true);

    const now = this.now();
    // After a first start the numbers of before and after an edit are not
    // the same experiment any more: flagged on the results page.
    if (behaviourChanged && exp.started_at) data.code_changed_at = now;
    data.updated_by = actor.id;

    const holdsSlots = status === AbExperimentStatus.PAUSED;
    if (holdsSlots && productsDiff?.add.length) {
      const busy = await this.findBusy(exp.id, productsDiff.add);
      if (busy) throw abErrors.productBusy(busy);
    }
    // Every check passed: only now is an owner asked to confirm new JS.
    if (codeChange?.js) await scope?.confirm?.('js');
    try {
      await this.prisma.$transaction(async (tx) => {
        const flip = await tx.abExperiment.updateMany({
          where: { id: exp.id, status },
          data,
        });
        // The status moved between the read and this write (e.g. resumed).
        if (flip.count === 0) throw forbid(changed[0] ?? 'css');
        if (productsDiff) {
          if (productsDiff.removeIds.length) {
            await tx.abExperimentProduct.deleteMany({
              where: {
                experiment_id: exp.id,
                id: { in: productsDiff.removeIds },
              },
            });
          }
          if (productsDiff.add.length) {
            await tx.abExperimentProduct.createMany({
              data: productsDiff.add.map((p) => ({
                experiment_id: exp.id,
                ...this.productRowData(exp.store_id, p),
                active: holdsSlots,
              })),
            });
          }
        }
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw abErrors.productBusy(
          (await this.findBusy(exp.id, productsDiff?.add ?? [])) ?? {},
        );
      }
      throw err;
    }
    this.cache.drop(exp.id);

    const label = { id: exp.id, name: newName };
    if (codeChange && code) {
      await this.record(
        actor,
        'ab_experiment.code_saved',
        exp.store_id,
        label,
        meta,
        this.codeFields(code, codeChange),
      );
    }
    if (changed.length) {
      await this.record(
        actor,
        'ab_experiment.updated',
        exp.store_id,
        label,
        meta,
        changed,
      );
    }
    return this.adminGet(exp.id);
  }

  // -- Transitions -----------------------------------------------------------

  async start(
    actor: AbActor,
    id: string,
    meta?: RequestMeta,
    scope?: AbOwnerScope,
  ): Promise<AbExperimentDetail> {
    const exp = await this.loadDetail(id, scope);
    if (exp.status !== AbExperimentStatus.DRAFT) {
      throw abErrors.invalidTransition(exp.status, 'start');
    }
    if (exp.products.length === 0) throw abErrors.noProducts();
    if (!exp.css.trim() && !exp.js.trim()) throw abErrors.noCode();
    await this.assertInEffect(exp.store_id);
    const targets = this.targetsOf(exp);
    const busy = await this.findBusy(exp.id, targets);
    if (busy) throw abErrors.productBusy(busy);
    await scope?.confirm?.('start');

    const now = this.now();
    try {
      await this.prisma.$transaction(async (tx) => {
        const flip = await tx.abExperiment.updateMany({
          where: { id: exp.id, status: AbExperimentStatus.DRAFT },
          data: {
            status: AbExperimentStatus.RUNNING,
            started_at: now,
            paused_at: null,
            updated_by: actor.id,
          },
        });
        if (flip.count === 0) {
          throw abErrors.invalidTransition(exp.status, 'start');
        }
        // The checks above read the row before this transaction: an edit
        // that emptied the products or the code in between must not leave a
        // RUNNING experiment with nothing to serve. A throw rolls back.
        const fresh = await tx.abExperiment.findUnique({
          where: { id: exp.id },
          select: { css: true, js: true },
        });
        const productCount = await tx.abExperimentProduct.count({
          where: { experiment_id: exp.id },
        });
        if (productCount === 0) throw abErrors.noProducts();
        if (!fresh || (!fresh.css.trim() && !fresh.js.trim())) {
          throw abErrors.noCode();
        }
        // Takes the product slots: the partial unique index refuses a
        // product another RUNNING / PAUSED experiment holds.
        await tx.abExperimentProduct.updateMany({
          where: { experiment_id: exp.id },
          data: { active: true },
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw abErrors.productBusy(
          (await this.findBusy(exp.id, targets)) ?? {},
        );
      }
      throw err;
    }
    return this.afterTransition(actor, exp, 'ab_experiment.started', meta);
  }

  async pause(
    actor: AbActor,
    id: string,
    meta?: RequestMeta,
    scope?: AbOwnerScope,
  ): Promise<AbExperimentDetail> {
    const exp = await this.loadDetail(id, scope);
    const flip = await this.prisma.abExperiment.updateMany({
      where: { id: exp.id, status: AbExperimentStatus.RUNNING },
      data: {
        status: AbExperimentStatus.PAUSED,
        paused_at: this.now(),
        updated_by: actor.id,
      },
    });
    if (flip.count === 0) throw abErrors.invalidTransition(exp.status, 'pause');
    return this.afterTransition(actor, exp, 'ab_experiment.paused', meta);
  }

  async resume(
    actor: AbActor,
    id: string,
    meta?: RequestMeta,
    scope?: AbOwnerScope,
  ): Promise<AbExperimentDetail> {
    const exp = await this.loadDetail(id, scope);
    if (exp.status !== AbExperimentStatus.PAUSED) {
      throw abErrors.invalidTransition(exp.status, 'resume');
    }
    await this.assertInEffect(exp.store_id);
    const flip = await this.prisma.abExperiment.updateMany({
      where: { id: exp.id, status: AbExperimentStatus.PAUSED },
      data: {
        status: AbExperimentStatus.RUNNING,
        paused_at: null,
        updated_by: actor.id,
      },
    });
    if (flip.count === 0) {
      throw abErrors.invalidTransition(exp.status, 'resume');
    }
    return this.afterTransition(actor, exp, 'ab_experiment.resumed', meta);
  }

  /** End by a platform admin. Final. */
  async end(
    actor: AbActor,
    id: string,
    meta?: RequestMeta,
  ): Promise<AbExperimentDetail> {
    const exp = await this.loadDetail(id);
    await this.endLoaded(actor, exp, meta);
    return this.adminGet(exp.id);
  }

  private async endLoaded(
    actor: AbActor,
    exp: DetailRow,
    meta?: RequestMeta,
  ): Promise<void> {
    const now = this.now();
    await this.prisma.$transaction(async (tx) => {
      const flip = await tx.abExperiment.updateMany({
        where: {
          id: exp.id,
          status: {
            in: [AbExperimentStatus.RUNNING, AbExperimentStatus.PAUSED],
          },
        },
        data: {
          status: AbExperimentStatus.ENDED,
          ended_at: now,
          ended_by: actor.id,
          ended_by_role: actor.role,
          updated_by: actor.id,
        },
      });
      if (flip.count === 0) throw abErrors.invalidTransition(exp.status, 'end');
      // Frees the product slots for the next experiment.
      await tx.abExperimentProduct.updateMany({
        where: { experiment_id: exp.id },
        data: { active: false },
      });
    });
    await this.afterTransition(actor, exp, 'ab_experiment.ended', meta, false);
  }

  private async afterTransition(
    actor: AbActor,
    exp: DetailRow,
    action: SecurityAction,
    meta: RequestMeta | undefined,
    read = true,
  ): Promise<AbExperimentDetail> {
    this.cache.drop(exp.id);
    await this.record(actor, action, exp.store_id, exp, meta);
    // The storefront answer of the store's product pages changed.
    await this.revalidation.revalidateStoreById(exp.store_id);
    return read ? this.adminGet(exp.id) : this.toDetail(exp, true);
  }

  // -- Admin: duplicate / delete / preview token -----------------------------

  async duplicate(
    actor: AbActor,
    id: string,
    name: string | undefined,
    meta?: RequestMeta,
    scope?: AbOwnerScope,
  ): Promise<AbExperimentDetail> {
    const exp = await this.loadDetail(id, scope);
    await this.assertAvailable(exp.store_id);
    const copyName =
      name !== undefined
        ? this.cleanName(name)
        : `${exp.name} (copy)`.slice(0, AB_NAME_MAX);
    const created = await this.prisma.abExperiment.create({
      data: {
        store_id: exp.store_id,
        name: copyName,
        notes: exp.notes,
        split_b: exp.split_b,
        css: exp.css,
        js: exp.js,
        targets: exp.targets,
        preview_token: newToken(),
        visitor_salt: newToken(),
        created_by: actor.id,
        updated_by: actor.id,
        products: {
          create: this.targetsOf(exp).map((p) =>
            this.productRowData(exp.store_id, p),
          ),
        },
      },
      select: { id: true, name: true },
    });
    await this.record(
      actor,
      'ab_experiment.created',
      exp.store_id,
      created,
      meta,
    );
    // The copy carries code: same audit line as a create with code.
    if (exp.css || exp.js) {
      await this.record(
        actor,
        'ab_experiment.code_saved',
        exp.store_id,
        created,
        meta,
        this.codeFields(
          {
            css: exp.css,
            js: exp.js,
            css_bytes: Buffer.byteLength(exp.css, 'utf8'),
            js_bytes: Buffer.byteLength(exp.js, 'utf8'),
          },
          { css: !!exp.css, js: !!exp.js },
        ),
      );
    }
    return this.adminGet(created.id);
  }

  /** Only a DRAFT can be deleted (an experiment that ran keeps its numbers). */
  async remove(
    actor: AbActor,
    id: string,
    meta?: RequestMeta,
    scope?: AbOwnerScope,
  ): Promise<void> {
    const exp = await this.loadDetail(id, scope);
    const gone = await this.prisma.abExperiment.deleteMany({
      where: { id: exp.id, status: AbExperimentStatus.DRAFT },
    });
    if (gone.count === 0)
      throw abErrors.invalidTransition(exp.status, 'delete');
    this.cache.drop(exp.id);
    await this.record(actor, 'ab_experiment.deleted', exp.store_id, exp, meta);
  }

  /** Replaces the preview token: links made with the old one stop working. */
  async regeneratePreviewToken(
    id: string,
    actor?: AbActor,
    meta?: RequestMeta,
    scope?: AbOwnerScope,
  ): Promise<{ preview_token: string }> {
    const exp = await this.loadDetail(id, scope);
    const token = newToken();
    const flip = await this.prisma.abExperiment.updateMany({
      where: { id: exp.id, status: { not: AbExperimentStatus.ENDED } },
      data: { preview_token: token },
    });
    if (flip.count === 0) {
      throw abErrors.invalidTransition(exp.status, 'preview-token');
    }
    // Audited as a change of the field; the token itself is never logged.
    if (actor) {
      await this.record(
        actor,
        'ab_experiment.updated',
        exp.store_id,
        exp,
        meta,
        ['preview_token'],
      );
    }
    return { preview_token: token };
  }

  // -- Admin: store helpers (picker, sections, settings) ---------------------

  async productPicker(storeId: string, query: AbProductPickerQueryDto) {
    const store = await this.storeById(storeId);
    await this.assertAvailable(store.id);
    const limit = query.limit ?? 20;
    const search = query.search?.trim();
    const titleFilter = search
      ? {
          translations: {
            some: { title: { contains: search, mode: 'insensitive' as const } },
          },
        }
      : {};
    const locale = await this.primaryLocale(store.id);
    const [own, custom] = await Promise.all([
      this.prisma.product.findMany({
        where: { creator_id: store.creator_id, ...titleFilter },
        orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
        take: limit,
        select: productRefSelect,
      }),
      this.prisma.customProduct.findMany({
        where: { creator_id: store.creator_id, ...titleFilter },
        orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
        take: limit,
        select: customProductRefSelect,
      }),
    ]);
    const refs = [
      ...own.map((row) => productRef(row, locale)),
      ...custom.map((row) => customProductRef(row, locale)),
    ].slice(0, limit);
    const busyRows = refs.length
      ? await this.prisma.abExperimentProduct.findMany({
          where: {
            active: true,
            OR: [
              {
                product_id: {
                  in: refs.filter((r) => r.kind === 'product').map((r) => r.id),
                },
              },
              {
                custom_product_id: {
                  in: refs
                    .filter((r) => r.kind === 'custom_product')
                    .map((r) => r.id),
                },
              },
            ],
          },
          select: {
            product_id: true,
            custom_product_id: true,
            experiment: { select: { id: true, name: true } },
          },
        })
      : [];
    const busy = new Map(
      busyRows.map((row) => [
        row.product_id ?? row.custom_product_id,
        { id: row.experiment.id, name: row.experiment.name },
      ]),
    );
    return {
      items: refs.map((ref) => ({
        ...ref,
        busy_experiment: busy.get(ref.id) ?? null,
      })),
    };
  }

  /** Sections of the store's PUBLISHED product template (snippet picker). */
  async sections(storeId: string) {
    const store = await this.storeById(storeId);
    const page = await this.prisma.page.findFirst({
      where: {
        store_id: store.id,
        type: 'PRODUCT_TEMPLATE',
        published_version_id: { not: null },
      },
      select: {
        published_version: { select: { snapshot: true, published_at: true } },
      },
    });
    const version = page?.published_version;
    if (!version) {
      return { has_template: false, published_at: null, sections: [] };
    }
    const raw = (version.snapshot as { sections?: unknown } | null)?.sections;
    const sections = (Array.isArray(raw) ? raw : [])
      .filter(
        (s): s is Record<string, unknown> =>
          !!s &&
          typeof s === 'object' &&
          typeof (s as { id?: unknown }).id === 'string' &&
          typeof (s as { section_key?: unknown }).section_key === 'string',
      )
      .map((s) => ({
        id: s.id as string,
        section_key: s.section_key as string,
        parent_id: typeof s.parent_id === 'string' ? s.parent_id : null,
        sort_order: typeof s.sort_order === 'number' ? s.sort_order : 0,
        // A publish snapshot holds visible sections only.
        is_hidden: s.is_hidden === true,
      }));
    return {
      has_template: true,
      published_at: version.published_at,
      sections,
    };
  }

  async getSettings(storeId: string) {
    const store = await this.storeById(storeId);
    return this.settingsView(store);
  }

  async putSettings(
    actor: AbActor,
    storeId: string,
    settings: { require_consent: boolean },
    meta?: RequestMeta,
  ) {
    const store = await this.storeById(storeId);
    // 403 when not available, 400 STORE_APP_SETTINGS_INVALID when malformed.
    await this.storeApps.updateSettings(store.id, AB_APP_KEY, {
      require_consent: settings.require_consent,
    });
    // Drops the cached app rows and revalidates the storefront.
    await this.storeApps.settingsChanged(store.id);
    await this.audit.record({
      actor,
      action: 'ab_testing.settings_updated',
      targetType: 'store',
      targetId: store.id,
      targetLabel: store.name,
      fields: ['require_consent'],
      meta,
    });
    return this.settingsView(store);
  }

  /** The settings view of the owner's own store, with what they may do. */
  async ownerSettings(userId: string) {
    const access = await this.ownerAccess(userId);
    const view = await this.settingsView(await this.storeById(access.storeId));
    return {
      ...view,
      store_type: access.storeType,
      can_manage: access.canManage,
      manage_blocked_reason: access.canManage
        ? null
        : ('NOT_INDEPENDENT' as const),
    };
  }

  private async settingsView(store: StoreRow) {
    const row = await this.appRow(store.id);
    return {
      store_id: store.id,
      // For the admin form: the label of a store it did not pick itself.
      store_name: store.name,
      store_slug: store.slug,
      store_public_host: await this.publicHostOf(store),
      app: { available: row.available, enabled: row.enabled },
      settings: normalizeAbTestingSettings(row.settings),
    };
  }

  // -- Store owner ------------------------------------------------------------

  /**
   * The owner's store and what they may do there. 403 unless the app is
   * available for the store. `canManage` is the M181b rule: only the owner
   * of an INDEPENDENT store authors experiments (the same store_type test
   * as the independent-only apps and the M182 free-shipping code); the owner
   * of a MARKETPLACE store reads what ran and may stop it.
   */
  async ownerAccess(userId: string): Promise<AbOwnerAccess> {
    const store = await this.storeApps.storeOfCreator(userId);
    const app = await this.appRow(store.id);
    if (!app.available) throw abErrors.appNotAvailable();
    return {
      storeId: store.id,
      storeType: store.store_type,
      canManage: store.store_type === StoreType.INDEPENDENT,
      app: { available: app.available, enabled: app.enabled },
    };
  }

  async ownerList(
    userId: string,
    query: OwnerAbExperimentsQueryDto,
  ): Promise<AbExperimentsPage> {
    const access = await this.ownerAccess(userId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // Without authoring rights the owner sees what runs or ran, never a
    // draft (not even when asking for that status).
    if (!access.canManage && query.status === AbExperimentStatus.DRAFT) {
      return { items: [], total: 0, page, limit };
    }
    const search = query.search?.trim();
    return this.list(
      {
        store_id: access.storeId,
        ...(query.status
          ? { status: query.status }
          : access.canManage
            ? {}
            : { status: { not: AbExperimentStatus.DRAFT } }),
        ...(search
          ? { name: { contains: search, mode: 'insensitive' as const } }
          : {}),
      },
      page,
      limit,
    );
  }

  /**
   * An experiment of the owner's store, or 404. A draft exists only for an
   * owner who authors (INDEPENDENT store).
   */
  private async ownerLoad(
    userId: string,
    id: string,
  ): Promise<{ exp: DetailRow; canManage: boolean }> {
    const access = await this.ownerAccess(userId);
    const exp = await this.prisma.abExperiment.findFirst({
      where: {
        id,
        store_id: access.storeId,
        ...(access.canManage
          ? {}
          : { status: { not: AbExperimentStatus.DRAFT } }),
      },
      select: detailSelect,
    });
    if (!exp) throw abErrors.experimentNotFound();
    return { exp, canManage: access.canManage };
  }

  /** The preview token is in the answer only for an owner who authors. */
  async ownerGet(userId: string, id: string): Promise<AbExperimentDetail> {
    const { exp, canManage } = await this.ownerLoad(userId, id);
    return this.toDetail(exp, canManage);
  }

  /** The id of an owner-visible experiment (for the results read), or 404. */
  async ownerExperimentId(userId: string, id: string): Promise<string> {
    return (await this.ownerLoad(userId, id)).exp.id;
  }

  /** Stop (end) an experiment of the own store: every owner may do this. */
  async ownerEnd(
    actor: AbActor,
    id: string,
    meta?: RequestMeta,
  ): Promise<AbExperimentDetail> {
    const { exp } = await this.ownerLoad(actor.id, id);
    await this.endLoaded(actor, exp, meta);
    return this.ownerGet(actor.id, exp.id);
  }

  // -- Public storefront payload ---------------------------------------------

  /**
   * The experiment of one product page, or null. Identical for every
   * visitor (nothing of the request but the slugs is read), so the caller
   * caches it under the store tag. Null, never an error, for everything
   * that must not show an experiment; only an unknown store slug is a 404.
   * Never holds a name, notes, the preview token, the salt or a counter.
   */
  async storefrontPayload(
    slug: string,
    productSlug: string,
    previewToken?: string,
  ): Promise<AbStorefrontPayload | null> {
    const store = await this.prisma.store.findUnique({
      where: { slug },
      select: { ...storeSelect, is_active: true },
    });
    if (!store) throw abErrors.storeNotFound();
    if (!store.is_active) return null;

    if (previewToken !== undefined) {
      return this.previewPayload(store, productSlug, previewToken);
    }

    // Fails closed: an unreadable app state counts as off.
    if (
      (await this.storeApps.enabledOrUnknown(store.id, AB_APP_KEY)) !== true
    ) {
      return null;
    }
    const target = await resolveProductTargetBySlug(
      this.prisma,
      store,
      productSlug,
    );
    if (!target) return null;
    const row = await this.prisma.abExperimentProduct.findFirst({
      where: {
        active: true,
        ...(target.kind === 'product'
          ? { product_id: target.id }
          : { custom_product_id: target.id }),
        experiment: {
          status: AbExperimentStatus.RUNNING,
          store_id: store.id,
        },
      },
      select: {
        experiment: {
          select: {
            id: true,
            split_b: true,
            css: true,
            js: true,
            targets: true,
          },
        },
      },
    });
    if (!row) return null;
    const settings = normalizeAbTestingSettings(
      await this.storeApps.getSettings(store.id, AB_APP_KEY),
    );
    return this.payloadOf(row.experiment, target.id, settings.require_consent);
  }

  /**
   * Preview by private token: a DRAFT, RUNNING or PAUSED experiment of this
   * store that lists the product. The app must be available; it need not be
   * enabled, so an admin can preview before the owner switches it on.
   */
  private async previewPayload(
    store: StoreRow,
    productSlug: string,
    token: string,
  ): Promise<AbStorefrontPayload | null> {
    if (typeof token !== 'string' || !PREVIEW_TOKEN_RE.test(token)) return null;
    const exp = await this.prisma.abExperiment.findUnique({
      where: { preview_token: token },
      select: {
        id: true,
        store_id: true,
        status: true,
        split_b: true,
        css: true,
        js: true,
        targets: true,
        preview_token: true,
        products: { select: { product_id: true, custom_product_id: true } },
      },
    });
    if (
      !exp ||
      exp.store_id !== store.id ||
      exp.status === AbExperimentStatus.ENDED
    ) {
      return null;
    }
    const a = Buffer.from(exp.preview_token, 'utf8');
    const b = Buffer.from(token, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    if (!(await this.appRow(store.id)).available) return null;
    const target = await resolveProductTargetBySlug(
      this.prisma,
      store,
      productSlug,
    );
    if (!target) return null;
    const listed = exp.products.some((p) =>
      target.kind === 'product'
        ? p.product_id === target.id
        : p.custom_product_id === target.id,
    );
    if (!listed) return null;
    const settings = normalizeAbTestingSettings(
      (await this.appRow(store.id)).settings,
    );
    return {
      ...this.payloadOf(exp, target.id, settings.require_consent),
      preview: true,
    };
  }

  private payloadOf(
    exp: {
      id: string;
      split_b: number;
      css: string;
      js: string;
      targets: string[];
    },
    productId: string,
    requireConsent: boolean,
  ): AbStorefrontPayload {
    return {
      v: 1,
      id: exp.id,
      product_id: productId,
      split_b: exp.split_b,
      css: exp.css,
      js: exp.js,
      targets: exp.targets,
      consent: requireConsent ? 'analytics' : 'none',
      // The consent purpose version lives in the storefront; the web fills
      // its own current version in when consent is 'analytics'.
      consent_pv: 0,
    };
  }

  // -- Shared reads ----------------------------------------------------------

  /** Summary of one experiment (results header). 404 when unknown. */
  async summary(id: string): Promise<AbExperimentSummary> {
    const row = await this.prisma.abExperiment.findUnique({
      where: { id },
      select: summarySelect,
    });
    if (!row) throw abErrors.experimentNotFound();
    const visitors = await this.visitorsOf([row.id]);
    return this.toSummary(row, visitors.get(row.id));
  }

  /** The app row of a store as stored (always fresh; defaults when absent). */
  async appRow(storeId: string) {
    const row = await this.prisma.storeApp.findUnique({
      where: { store_id_app_key: { store_id: storeId, app_key: AB_APP_KEY } },
      select: { available: true, enabled: true, settings: true },
    });
    return {
      available: row?.available ?? false,
      enabled: (row?.available ?? false) && (row?.enabled ?? false),
      settings: row?.settings ?? {},
    };
  }

  private async list(
    where: Prisma.AbExperimentWhereInput,
    page: number,
    limit: number,
  ): Promise<AbExperimentsPage> {
    const [rows, total] = await Promise.all([
      this.prisma.abExperiment.findMany({
        where,
        orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: summarySelect,
      }),
      this.prisma.abExperiment.count({ where }),
    ]);
    const visitors = await this.visitorsOf(rows.map((r) => r.id));
    return {
      items: rows.map((row) => this.toSummary(row, visitors.get(row.id))),
      total,
      page,
      limit,
    };
  }

  /** Counted visitors per experiment and variant (one grouped read). */
  private async visitorsOf(
    ids: string[],
  ): Promise<Map<string, { A: number; B: number }>> {
    const out = new Map<string, { A: number; B: number }>();
    if (!ids.length) return out;
    const groups = await this.prisma.abExperimentDaily.groupBy({
      by: ['experiment_id', 'variant'],
      where: { experiment_id: { in: ids } },
      _sum: { visitors: true },
    });
    for (const g of groups) {
      const entry = out.get(g.experiment_id) ?? { A: 0, B: 0 };
      if (g.variant === 'A' || g.variant === 'B') {
        entry[g.variant] = g._sum.visitors ?? 0;
      }
      out.set(g.experiment_id, entry);
    }
    return out;
  }

  /** With a scope, an experiment of another store does not exist (404). */
  private async loadDetail(
    id: string,
    scope?: AbOwnerScope,
  ): Promise<DetailRow> {
    const exp = scope
      ? await this.prisma.abExperiment.findFirst({
          where: { id, store_id: scope.storeId },
          select: detailSelect,
        })
      : await this.prisma.abExperiment.findUnique({
          where: { id },
          select: detailSelect,
        });
    if (!exp) throw abErrors.experimentNotFound();
    return exp;
  }

  private toSummary(
    row: SummaryRow | DetailRow,
    visitors?: { A: number; B: number },
  ): AbExperimentSummary {
    return {
      id: row.id,
      store_id: row.store_id,
      store_name: row.store.name,
      store_slug: row.store.slug,
      name: row.name,
      status: row.status,
      split_b: row.split_b,
      goal: 'add_to_cart',
      products_count: row._count.products,
      started_at: row.started_at,
      paused_at: row.paused_at,
      ended_at: row.ended_at,
      days_running: abDaysRunning(row.started_at, row.ended_at, this.now()),
      visitors: visitors ?? { A: 0, B: 0 },
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private async toDetail(
    row: DetailRow,
    withPreviewToken: boolean,
  ): Promise<AbExperimentDetail> {
    const [visitors, app, publicHost] = await Promise.all([
      this.visitorsOf([row.id]),
      this.appRow(row.store_id),
      this.publicHostOf({
        id: row.store_id,
        custom_domain: row.store.custom_domain,
      }),
    ]);
    const locale = row.store.language_config?.primary_locale ?? 'en';
    const check = validateAbCode(row.css, row.js);
    const products: AbProductRef[] = [];
    for (const p of row.products) {
      if (p.product) products.push(productRef(p.product, locale));
      else if (p.custom_product) {
        products.push(customProductRef(p.custom_product, locale));
      }
    }
    return {
      ...this.toSummary(row, visitors.get(row.id)),
      store_public_host: publicHost,
      notes: row.notes,
      css: row.css,
      js: row.js,
      css_bytes: abUtf8Bytes(row.css),
      js_bytes: abUtf8Bytes(row.js),
      targets: row.targets,
      code_warnings: check.ok ? check.warnings : [],
      code_changed_at: row.code_changed_at,
      products,
      ended_by_role:
        row.ended_by_role === 'ADMIN' || row.ended_by_role === 'CREATOR'
          ? row.ended_by_role
          : null,
      app: { available: app.available, enabled: app.enabled },
      settings: normalizeAbTestingSettings(app.settings),
      ...(withPreviewToken ? { preview_token: row.preview_token } : {}),
    };
  }

  // -- Helpers ---------------------------------------------------------------

  /** Real public host of the store (same rule as emails / Kustom), else null. */
  private publicHostOf(store: {
    id: string;
    custom_domain: string | null;
  }): Promise<string | null> {
    return loadPublicHost(
      { prisma: this.prisma, storeApps: this.storeApps },
      store,
    );
  }

  private async storeById(storeId: string): Promise<StoreRow> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: storeSelect,
    });
    if (!store) throw abErrors.storeNotFound();
    return store;
  }

  private async primaryLocale(storeId: string): Promise<string> {
    const config = await this.prisma.storeLanguageConfig.findUnique({
      where: { store_id: storeId },
      select: { primary_locale: true },
    });
    return config?.primary_locale ?? 'en';
  }

  private async assertAvailable(storeId: string): Promise<void> {
    if (!(await this.appRow(storeId)).available) {
      throw abErrors.appNotAvailable();
    }
  }

  /** Available AND enabled, read fresh (start / resume). */
  private async assertInEffect(storeId: string): Promise<void> {
    if (!(await this.appRow(storeId)).enabled) throw abErrors.appNotEnabled();
  }

  private cleanName(raw: string): string {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name || name.length > AB_NAME_MAX) throw abErrors.nameInvalid();
    return name;
  }

  private cleanNotes(raw: string | null | undefined): string | null {
    const notes = typeof raw === 'string' ? raw.trim() : '';
    if (notes.length > AB_NOTES_MAX) throw abErrors.notesTooLong();
    return notes || null;
  }

  private cleanSplit(raw: number): number {
    if (!Number.isInteger(raw) || raw < 1 || raw > 99) {
      throw abErrors.splitInvalid();
    }
    return raw;
  }

  private checkCode(css: string, js: string) {
    const check = validateAbCode(css, js);
    if (!check.ok) {
      throw abErrors.code(check.code, check.field, AB_CODE_MAX_BYTES);
    }
    return check;
  }

  /**
   * The product list of a save: every entry must be a product (or custom
   * product) of the store's creator, listed once.
   */
  private async resolveProducts(
    store: StoreRow,
    refs: AbProductRefDto[],
  ): Promise<AbProductTarget[]> {
    if (refs.length > AB_MAX_PRODUCTS) {
      throw abErrors.tooManyProducts(AB_MAX_PRODUCTS);
    }
    const seen = new Set<string>();
    for (const ref of refs) {
      // One id is one cart line id whatever the kind says.
      if (seen.has(ref.id)) throw abErrors.productInvalid(ref.id);
      seen.add(ref.id);
    }
    const ownIds = refs.filter((r) => r.kind === 'product').map((r) => r.id);
    const customIds = refs
      .filter((r) => r.kind === 'custom_product')
      .map((r) => r.id);
    const [own, custom] = await Promise.all([
      ownIds.length
        ? this.prisma.product.findMany({
            where: { id: { in: ownIds }, creator_id: store.creator_id },
            select: { id: true },
          })
        : [],
      customIds.length
        ? this.prisma.customProduct.findMany({
            where: { id: { in: customIds }, creator_id: store.creator_id },
            select: { id: true },
          })
        : [],
    ]);
    const found = new Set([...own, ...custom].map((r) => r.id));
    for (const ref of refs) {
      if (!found.has(ref.id)) throw abErrors.productInvalid(ref.id);
    }
    return refs.map((r) => ({ kind: r.kind, id: r.id }));
  }

  private productRowData(storeId: string, target: AbProductTarget) {
    return {
      store_id: storeId,
      product_id: target.kind === 'product' ? target.id : null,
      custom_product_id: target.kind === 'custom_product' ? target.id : null,
    };
  }

  private targetsOf(exp: DetailRow): AbProductTarget[] {
    const out: AbProductTarget[] = [];
    for (const row of exp.products) {
      if (row.product_id) out.push({ kind: 'product', id: row.product_id });
      else if (row.custom_product_id) {
        out.push({ kind: 'custom_product', id: row.custom_product_id });
      }
    }
    return out;
  }

  /** Another RUNNING / PAUSED experiment that holds one of the products. */
  private async findBusy(
    experimentId: string,
    targets: AbProductTarget[],
  ): Promise<{
    product_id: string;
    experiment_id: string;
    experiment_name: string;
  } | null> {
    if (!targets.length) return null;
    const row = await this.prisma.abExperimentProduct.findFirst({
      where: {
        active: true,
        experiment_id: { not: experimentId },
        OR: [
          {
            product_id: {
              in: targets.filter((t) => t.kind === 'product').map((t) => t.id),
            },
          },
          {
            custom_product_id: {
              in: targets
                .filter((t) => t.kind === 'custom_product')
                .map((t) => t.id),
            },
          },
        ],
      },
      select: {
        product_id: true,
        custom_product_id: true,
        experiment: { select: { id: true, name: true } },
      },
    });
    if (!row) return null;
    return {
      product_id: row.product_id ?? row.custom_product_id ?? '',
      experiment_id: row.experiment.id,
      experiment_name: row.experiment.name,
    };
  }

  /**
   * Audit fields of a code save: the changed boxes with a short hash and the
   * size of each. The code text itself is never copied into the log.
   */
  private codeFields(
    code: { css: string; js: string; css_bytes: number; js_bytes: number },
    changed: { css: boolean; js: boolean },
  ): string[] {
    const fields: string[] = [];
    if (changed.css) fields.push('css');
    if (changed.js) fields.push('js');
    if (changed.css) {
      fields.push(
        `css_sha256:${sha12(code.css)}`,
        `css_bytes:${code.css_bytes}`,
      );
    }
    if (changed.js) {
      fields.push(`js_sha256:${sha12(code.js)}`, `js_bytes:${code.js_bytes}`);
    }
    return fields;
  }

  private record(
    actor: AbActor,
    action: SecurityAction,
    storeId: string,
    exp: { id: string; name: string },
    meta?: RequestMeta,
    fields?: string[],
  ): Promise<void> {
    return this.audit.record({
      actor,
      action,
      targetType: 'store',
      targetId: storeId,
      targetLabel: `${exp.name} (${exp.id})`,
      ...(fields ? { fields } : {}),
      meta,
    });
  }
}
