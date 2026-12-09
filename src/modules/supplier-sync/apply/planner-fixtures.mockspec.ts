import {
  DEFAULT_APPLY_OPTIONS,
  type ApplyOptions,
} from '../supplier-sync.constants';
import {
  NO_MODEL_PRICE,
  readApplied,
  type ApplySettings,
  type CollectionIndex,
  type LedgerModelRaw,
  type LedgerModelView,
  type LedgerVariantRaw,
  type LedgerVariantView,
  type ModelLocks,
  type ModelPlan,
  type ModelPrice,
  type PlanInput,
  type ShopProduct,
  type ShopVariant,
} from './apply.types';
import { renameInConfig } from './option-builder';

/*
 * Builders for the unit specs of the mapper and the planner, and a small
 * stand-in for the product writer: `executePlan` applies a ModelPlan to
 * in-memory rows the way the real writer applies it to the tables, so a spec
 * can plan, "write" and plan again (the idempotency rule of section 5.4).
 * No database, no clock.
 */

export const RUN_ID = 'run-apply-1';
export const READ_ID = 'run-read-1';
export const LANG = 'en-GB';
export const MEDIA_SUFFIXES = ['.gorfactory.es'];

export function makeSettings(
  over: Partial<Omit<ApplySettings, 'options' | 'scope'>> & {
    options?: Partial<ApplyOptions>;
    scope?: Partial<ApplySettings['scope']>;
  } = {},
): ApplySettings {
  const { options, scope, ...rest } = over;
  return {
    scope: {
      run_id: RUN_ID,
      owner: 'runner-1',
      connection_id: 'conn-1',
      connector_key: 'roly',
      store_id: 'store-1',
      creator_id: 'creator-1',
      primary_locale: 'sv',
      ...scope,
    },
    options: { ...DEFAULT_APPLY_OPTIONS, ...options },
    text_lang: LANG,
    text_lang_is_primary: false,
    platform_category_id: 'platform-cat-1',
    exclude_outlet: true,
    ledger_run_id: READ_ID,
    archive_allowed: true,
    absence_trusted: true,
    images_allowed: false,
    media_host_suffixes: MEDIA_SUFFIXES,
    ...rest,
  };
}

export function makeModel(
  over: Partial<Omit<LedgerModelView, 'raw'>> & { raw?: LedgerModelRaw } = {},
): LedgerModelView {
  const { raw, ...rest } = over;
  return {
    id: 'lm-1',
    supplier_code: 'CA6554',
    model_id: '6554',
    origin: 'roly',
    gender: null,
    family: 'CA',
    state: 'ACTIVE',
    missing_count: 0,
    source_hash: 'h-model',
    variant_count: 0,
    last_seen_run_id: READ_ID,
    raw: {
      text: {
        [LANG]: {
          title_src: 'BEAGLE',
          description: 'Short sleeve t-shirt.',
          composition: '100% cotton',
          family: 'T-SHIRT',
        },
      },
      images: [],
      category_ids: [],
      is_for_children: false,
      children_mixed: false,
      outlet: false,
      uncatalog: false,
      ...raw,
    },
    product_id: null,
    applied_hash: null,
    applied: null,
    locks: null,
    applied_at: null,
    last_apply_run_id: null,
    last_apply_action: null,
    ...rest,
  };
}

const COLOR_NAMES: Record<string, string> = {
  '01': 'WHITE',
  '02': 'BLACK',
  '05': 'RED',
};
const SIZE_NAMES: Record<string, string> = {
  '1': 'S',
  '2': 'M',
  '3': 'L',
  '4': 'XL',
};

export function makeVariant(
  color: string | null,
  size: string | null,
  over: Partial<Omit<LedgerVariantView, 'raw'>> & {
    raw?: LedgerVariantRaw;
    color_name?: string | null;
    size_name?: string | null;
  } = {},
): LedgerVariantView {
  const { raw, color_name, size_name, ...rest } = over;
  const sku = `CA6554${size ?? ''}${color ?? ''}`;
  return {
    id: `lv-${sku}`,
    supplier_sku: sku,
    model_code: 'CA6554',
    color_code: color,
    size_code: size,
    state: 'ACTIVE',
    source_hash: `h-${sku}`,
    last_seen_run_id: READ_ID,
    raw: {
      text: {
        [LANG]: {
          color_src:
            color_name !== undefined
              ? color_name
              : color
                ? (COLOR_NAMES[color] ?? null)
                : null,
          size:
            size_name !== undefined
              ? size_name
              : size
                ? (SIZE_NAMES[size] ?? null)
                : null,
        },
      },
      color_hex: color === '01' ? '#FFFFFF' : color === '02' ? '000000' : null,
      color_hex2: null,
      image: null,
      outlet: false,
      uncatalog: false,
      ...raw,
    },
    variant_id: null,
    sync_deactivated: null,
    ...rest,
  };
}

/** White and black, S and M: four variants. */
export function fourVariants(): LedgerVariantView[] {
  return [
    makeVariant('01', '1'),
    makeVariant('01', '2'),
    makeVariant('02', '1'),
    makeVariant('02', '2'),
  ];
}

export function makeIndex(
  categories: Record<string, { id: string; sort?: number }> = {},
  rules: Record<string, string> = {},
): CollectionIndex {
  return {
    by_category: new Map(
      Object.entries(categories).map(([cat, v]) => [
        cat,
        { creator_category_id: v.id, sort_order: v.sort ?? 0 },
      ]),
    ),
    by_rule: new Map(Object.entries(rules)),
  };
}

/** The rows of one model as a spec holds them between two plans. */
export interface Rows {
  model: LedgerModelView;
  variants: LedgerVariantView[];
  shop: ShopProduct | null;
}

export function planInput(
  rows: Rows,
  settings: ApplySettings,
  collections: CollectionIndex = makeIndex(),
  price: ModelPrice = NO_MODEL_PRICE,
): PlanInput {
  return {
    model: rows.model,
    variants: rows.variants,
    shop: rows.shop,
    price,
    collections,
    settings,
  };
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

let nextId = 0;
const newId = (prefix: string): string => `${prefix}-${(nextId += 1)}`;

/**
 * Applies a plan to the rows as the product writer does: the shop rows, and
 * the ledger columns of the model and its variants. Returns new rows; a plan
 * with `write: false` changes nothing.
 */
export function executePlan(
  rows: Rows,
  plan: ModelPlan,
  settings: ApplySettings,
): Rows {
  if (!plan.write) return rows;
  const model = { ...rows.model };
  const variants = rows.variants.map((v) => ({ ...v }));
  let shop: ShopProduct | null = rows.shop ? clone(rows.shop) : null;
  const ledgerOf = (sku: string) =>
    variants.find((v) => v.supplier_sku === sku)!;

  if (plan.product?.create && plan.text?.create) {
    const p = plan.product.create;
    shop = {
      id: newId('product'),
      external_ref: p.external_ref,
      status: p.status,
      brand: p.brand,
      mpn: p.mpn,
      base_price: p.base_price,
      variant_option_config: clone(p.variant_option_config),
      primary_creator_category_id: p.primary_creator_category_id,
      translation: {
        locale: plan.text.create.locale,
        title: plan.text.create.title,
        description: plan.text.create.description,
        slug: plan.text.create.slug_base,
      },
      variants: [],
      link_ids: [],
      images: [],
    };
  }
  if (shop) {
    for (const rename of plan.option_renames ?? []) {
      for (const v of shop.variants) {
        const options = v.options as Record<string, string>;
        const value = options[rename.option];
        if (typeof value === 'string' && Object.hasOwn(rename.map, value)) {
          options[rename.option] = rename.map[value];
        }
      }
      shop.variant_option_config = renameInConfig(shop.variant_option_config, [
        rename,
      ]);
    }
    if (plan.product?.set) Object.assign(shop, plan.product.set);
    if (plan.text?.set && shop.translation) {
      Object.assign(shop.translation, plan.text.set);
    }
    if (plan.option_config) {
      shop.variant_option_config = clone(plan.option_config);
    }
    for (const c of plan.variants.create) {
      const row: ShopVariant = {
        id: newId('variant'),
        external_ref: c.external_ref,
        options: clone(c.options),
        is_active: c.is_active,
        price_adjustment: c.price_adjustment,
      };
      shop.variants.push(row);
      const ledger = ledgerOf(c.supplier_sku);
      ledger.variant_id = row.id;
      ledger.sync_deactivated = c.sync_deactivated;
    }
    const shopVariant = (id: string) => shop.variants.find((v) => v.id === id)!;
    for (const ref of plan.variants.activate) {
      shopVariant(ref.variant_id).is_active = true;
      ledgerOf(ref.supplier_sku).sync_deactivated = false;
    }
    for (const ref of plan.variants.deactivate) {
      shopVariant(ref.variant_id).is_active = false;
      ledgerOf(ref.supplier_sku).sync_deactivated = true;
    }
    for (const ref of plan.variants.relink) {
      ledgerOf(ref.supplier_sku).variant_id = ref.variant_id;
    }
    shop.link_ids = [
      ...shop.link_ids.filter((id) => !plan.links.remove.includes(id)),
      ...plan.links.add,
    ];
    if (plan.images) {
      shop.images = [
        ...shop.images.filter((i) => !plan.images!.remove_ids.includes(i.id)),
        ...plan.images.create.map((i) => ({
          id: newId('image'),
          url: i.url,
          variant_id: null,
          sort_order: i.sort_order,
        })),
      ];
    }
    model.product_id = shop.id;
  }

  if (plan.ledger.state !== undefined) model.state = plan.ledger.state;
  if (plan.ledger.applied !== undefined) {
    // Through JSON and the lenient reader, as the column is read back.
    model.applied = readApplied(clone(plan.ledger.applied));
  }
  if (plan.ledger.applied_hash !== undefined) {
    model.applied_hash = plan.ledger.applied_hash;
  }
  const locks: ModelLocks = { ...(model.locks ?? {}) };
  for (const group of plan.locks_new) {
    locks[group] = {
      at: '2026-12-09T00:00:00.000Z',
      run_id: settings.scope.run_id,
    };
  }
  for (const group of plan.ledger.locks_clear ?? []) delete locks[group];
  model.locks = Object.keys(locks).length ? locks : null;
  model.last_apply_run_id = settings.scope.run_id;
  model.last_apply_action = plan.action;
  return { model, variants, shop };
}

/** Every key of a value, at any depth (to assert a key is nowhere). */
export function deepKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) deepKeys(v, out);
  else if (value instanceof Map) {
    for (const v of value.values()) deepKeys(v, out);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      deepKeys(v, out);
    }
  }
  return out;
}
