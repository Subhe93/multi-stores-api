import type { Prisma } from '@prisma/client';
import type { IssueLevel } from '../supplier-sync.constants';

// Constants of the import writer (plans/namez-business/PHASE2-DESIGN.md):
// keys, names, caps, the ledger columns stage B may read, and the small pure
// helpers every part must agree on (reference keys, locale lookups). No
// database client, no clock, no environment read in this file.

// -- Reference keys (section 0, "Keys") ---------------------------------------

/** `sup:<connector>:` — the prefix of every reference the import writes. */
export const refPrefix = (connectorKey: string): string =>
  `sup:${connectorKey}:`;
/** Reference of the shop product of a supplier model. */
export const modelRef = (connectorKey: string, supplierCode: string): string =>
  `sup:${connectorKey}:model:${supplierCode}`;
/** Reference of the shop variant of a supplier item. */
export const variantRef = (connectorKey: string, supplierSku: string): string =>
  `sup:${connectorKey}:variant:${supplierSku}`;
/** Reference of the collection of a supplier category. */
export const categoryRef = (connectorKey: string, supplierCatId: string) =>
  `sup:${connectorKey}:cat:${supplierCatId}`;
/** Reference of a rule collection (brand and audience groups). */
export const autoRef = (connectorKey: string, ruleKey: string): string =>
  `sup:${connectorKey}:auto:${ruleKey}`;
/** Longest reference the shop columns hold. */
export const EXTERNAL_REF_MAX = 191;

/**
 * Stand-in id of a collection a plan creates but that does not exist yet (a
 * dry run writes no collection). Never written to a table.
 */
export const PENDING_COLLECTION_PREFIX = 'pending:';
export const pendingCollectionId = (externalRef: string): string =>
  `${PENDING_COLLECTION_PREFIX}${externalRef}`;
export const isPendingCollectionId = (id: string): boolean =>
  id.startsWith(PENDING_COLLECTION_PREFIX);

// -- Caps and timings (sections 3, 6, 7, 9.3, 12) -----------------------------

/** Models of one batch: one read of shop state, one transaction per model. */
export const APPLY_BATCH_MODELS = 25;
/** A model with more variants is skipped (MODEL_TOO_LARGE). */
export const MAX_VARIANTS_PER_MODEL = 500;
/** Collections written in one transaction of the collections stage. */
export const COLLECTIONS_PER_TX = 50;
/** Deepest collection level (root = 0): the platform allows three levels. */
export const COLLECTION_MAX_DEPTH = 2;
/** Depth cap of the walk up a supplier category's parents. */
export const CATEGORY_WALK_MAX = 8;

/** `SET LOCAL` values of every writing transaction. */
export const TX_LOCK_TIMEOUT = '3s';
export const TX_STATEMENT_TIMEOUT = '15s';
/** Prisma interactive transaction options. */
export const TX_TIMEOUT_MS = 20_000;
export const TX_MAX_WAIT_MS = 5_000;
/** Wait before the single retry of a model that hit a lock timeout. */
export const WRITE_RETRY_WAIT_MS = 2_000;
/** This many models in a row failing on a lock fail the run. */
export const MAX_WRITE_FAILURE_STREAK = 10;

export const TITLE_MAX = 300;
/** Characters of supplier description read before it is escaped. */
export const DESCRIPTION_SOURCE_MAX = 8_000;
export const COMPOSITION_SOURCE_MAX = 2_000;
export const BRAND_MAX = 70;
export const MPN_MAX = 70;
export const OPTION_VALUE_MAX = 200;
export const COLLECTION_NAME_MAX = 200;
/** Gallery images written in image mode 'supplier_url'. */
export const MAX_GALLERY_IMAGES = 12;

/** A model missing in this many whole reads is archived. */
export const ARCHIVE_MISSING_COUNT = 2;
/** Share of imported models (or active variants) one run may switch off. */
export const GUARD_DEACTIVATION_SHARE = 0.1;
/** The share guard applies from this many imported models. */
export const GUARD_MIN_IMPORTED = 100;
/** A model list under this share of the last whole read stops the run. */
export const GUARD_SHORT_LIST_SHARE = 0.5;

/** Sample models of a dry run's preview. */
export const PREVIEW_SAMPLE_MODELS = 20;
/** Option values of one sample shown per option. */
export const PREVIEW_SAMPLE_VALUES = 12;

/** Keys of the two blocks the import adds to a run report. */
export const REPORT_KEY_APPLY_PREVIEW = 'apply_preview';
export const REPORT_KEY_APPLY = 'apply';

// -- Stages of an apply (section 9.4) -----------------------------------------

export const APPLY_STAGES = [
  'fetch',
  'plan',
  'collections',
  'products',
  'finalize',
  'report',
] as const;
export type ApplyStage = (typeof APPLY_STAGES)[number];

// -- Actions and states -------------------------------------------------------

export const MODEL_ACTIONS = [
  'CREATE',
  'UPDATE',
  'UNCHANGED',
  'SKIP',
  'ARCHIVE',
  'RESTORE',
] as const;
export type ModelAction = (typeof MODEL_ACTIONS)[number];

/** SupplierModel.last_apply_action: the planned action, or ERROR. */
export const LAST_APPLY_ACTIONS = [...MODEL_ACTIONS, 'ERROR'] as const;
export type LastApplyAction = (typeof LAST_APPLY_ACTIONS)[number];

/** SupplierModel.state. */
export const LEDGER_MODEL_STATES = [
  'ACTIVE',
  'MISSING',
  'ARCHIVED',
  'EXCLUDED',
] as const;
export type LedgerModelState = (typeof LEDGER_MODEL_STATES)[number];

/** SupplierCategoryMap.mode; a null column is AUTO. */
export const CATEGORY_MODES = ['AUTO', 'MAPPED', 'IGNORED'] as const;
export type CategoryMode = (typeof CATEGORY_MODES)[number];
export const categoryModeOf = (raw: string | null | undefined): CategoryMode =>
  raw === 'MAPPED' || raw === 'IGNORED' ? raw : 'AUTO';

/** Field groups of a product the owner may have edited (SupplierModel.locks). */
export const FIELD_GROUPS = [
  'title',
  'description',
  'brand',
  'mpn',
  'status',
] as const;
export type FieldGroup = (typeof FIELD_GROUPS)[number];
/** The groups a run with `refresh_text` may rewrite. */
export const TEXT_FIELD_GROUPS = [
  'title',
  'description',
  'brand',
  'mpn',
] as const satisfies readonly FieldGroup[];

/** Product statuses of the shop, as text (the enum is not imported here). */
export const SHOP_PRODUCT_STATUSES = [
  'DRAFT',
  'PENDING_REVIEW',
  'REJECTED',
  'PUBLISHED',
  'ARCHIVED',
] as const;
export type ShopProductStatus = (typeof SHOP_PRODUCT_STATUSES)[number];

// -- Issue codes (section 11) -------------------------------------------------

export const APPLY_ISSUE_CODES = [
  'MODEL_TOO_LARGE',
  'OPTION_MISSING',
  'COLOR_NAME_DUPLICATE',
  'GENDER_UNMAPPED',
  'CATEGORY_DEPTH_FLATTENED',
  'CATEGORY_UNMAPPED',
  'OPTION_CONFIG_INVALID',
  'SLUG_COLLISION',
  'FIELD_LOCKED',
  'PRODUCT_DELETED_BY_OWNER',
  'VARIANT_RECREATED',
  // A shop variant without the import's reference already carries the same
  // options: the import does not create a second row.
  'VARIANT_UNLINKED',
  'WRITE_LOCK_TIMEOUT',
  'WRITE_FAILED',
  'MODEL_ARCHIVED',
  'MODEL_RESTORED',
  // The model is excluded by the owner (a SKIP reason, not stored as an issue).
  'MODEL_EXCLUDED',
  // The model has no usable name in the text language (nothing is written).
  'TITLE_MISSING',
  // An image address was left out (not https on a supplier media host).
  'IMAGE_REFUSED',
  // Guards: the run stops before the first shop write (section 9.3, R1).
  'GUARD_DEACTIVATION_SHARE',
  'GUARD_EMPTY_LEDGER',
  'GUARD_STORE_UNREADABLE',
  'GUARD_APP_OFF',
  'GUARD_SHORT_LIST',
  'GUARD_ENV_DEVELOPMENT',
  'GUARD_LEDGER_UNQUALIFIED',
  // Phase 8 (a) (PHASE8-DESIGN 6, 12): a product already in the target
  // language keeps its stored text because a changed field is not usable
  // in that language yet (never back to the source language).
  'TRANSLATION_PENDING',
  // Phase 8 (a): no complete target-language text; the model is written in
  // the source language as an unready draft, or skipped.
  'TEXT_UNTRANSLATED',
] as const;
export type ApplyIssueCode = (typeof APPLY_ISSUE_CODES)[number];

/** The level an issue of each code is stored with. */
export const APPLY_ISSUE_LEVEL: Readonly<Record<ApplyIssueCode, IssueLevel>> = {
  MODEL_TOO_LARGE: 'WARN',
  OPTION_MISSING: 'INFO',
  COLOR_NAME_DUPLICATE: 'INFO',
  GENDER_UNMAPPED: 'WARN',
  CATEGORY_DEPTH_FLATTENED: 'INFO',
  CATEGORY_UNMAPPED: 'INFO',
  OPTION_CONFIG_INVALID: 'ERROR',
  SLUG_COLLISION: 'INFO',
  FIELD_LOCKED: 'INFO',
  PRODUCT_DELETED_BY_OWNER: 'INFO',
  VARIANT_RECREATED: 'INFO',
  VARIANT_UNLINKED: 'WARN',
  WRITE_LOCK_TIMEOUT: 'WARN',
  WRITE_FAILED: 'ERROR',
  MODEL_ARCHIVED: 'WARN',
  MODEL_RESTORED: 'INFO',
  MODEL_EXCLUDED: 'INFO',
  TITLE_MISSING: 'WARN',
  IMAGE_REFUSED: 'WARN',
  GUARD_DEACTIVATION_SHARE: 'ERROR',
  GUARD_EMPTY_LEDGER: 'ERROR',
  GUARD_STORE_UNREADABLE: 'ERROR',
  GUARD_APP_OFF: 'ERROR',
  GUARD_SHORT_LIST: 'ERROR',
  GUARD_ENV_DEVELOPMENT: 'ERROR',
  GUARD_LEDGER_UNQUALIFIED: 'ERROR',
  TRANSLATION_PENDING: 'WARN',
  TEXT_UNTRANSLATED: 'INFO',
};

/** The guard codes (a subset of the issue codes). */
export const APPLY_GUARD_CODES = [
  'GUARD_DEACTIVATION_SHARE',
  'GUARD_EMPTY_LEDGER',
  'GUARD_STORE_UNREADABLE',
  'GUARD_APP_OFF',
  'GUARD_SHORT_LIST',
  'GUARD_ENV_DEVELOPMENT',
  'GUARD_LEDGER_UNQUALIFIED',
] as const satisfies readonly ApplyIssueCode[];
export type ApplyGuardCode = (typeof APPLY_GUARD_CODES)[number];

// -- Names in the store's primary locale (sections 3.4, 3.6) ------------------

/** Two-letter language of a locale: 'sv-SE' and 'sv' are both 'sv'. */
export const languageOf = (locale: string): string =>
  locale.trim().toLowerCase().split(/[-_]/)[0] ?? '';

/** Locale used when the table has no entry for the store's language. */
export const NAME_FALLBACK_LANGUAGE = 'en';

export interface OptionNames {
  color: string;
  size: string;
}

/** Canonical option names. The listing already recognises all four. */
export const OPTION_NAMES: Readonly<Record<string, OptionNames>> = {
  sv: { color: 'Färg', size: 'Storlek' },
  en: { color: 'Colour', size: 'Size' },
};

export const optionNamesFor = (locale: string): OptionNames =>
  Object.hasOwn(OPTION_NAMES, languageOf(locale))
    ? OPTION_NAMES[languageOf(locale)]
    : OPTION_NAMES[NAME_FALLBACK_LANGUAGE];

/** `style` of the two entries of the option config. */
export const OPTION_STYLE_COLOR = 'color';
export const OPTION_STYLE_SIZE = 'text';

/** Label in front of the composition paragraph of a description. */
export const COMPOSITION_LABELS: Readonly<Record<string, string>> = {
  sv: 'Material',
  en: 'Composition',
};
export const compositionLabelFor = (locale: string): string =>
  Object.hasOwn(COMPOSITION_LABELS, languageOf(locale))
    ? COMPOSITION_LABELS[languageOf(locale)]
    : COMPOSITION_LABELS[NAME_FALLBACK_LANGUAGE];

/** Display name of SupplierModel.origin (Product.brand). */
export const BRAND_DISPLAY: Readonly<Record<string, string>> = {
  roly: 'Roly',
  stamina: 'Stamina',
};

// Rule collections. A rule key is the SupplierAutoCollection.rule_key and the
// tail of the collection's reference (`sup:<connector>:auto:<rule key>`).
export const AUTO_RULE_BRANDS = 'brands';
export const AUTO_RULE_AUDIENCE = 'audience';
export const AUDIENCE_KEYS = ['men', 'women', 'unisex', 'kids'] as const;
export type AudienceKey = (typeof AUDIENCE_KEYS)[number];
export const brandRuleKey = (origin: string): string => `brand:${origin}`;
export const audienceRuleKey = (key: AudienceKey): string => `audience:${key}`;

export interface AutoRule {
  rule_key: string;
  /** Rule key of the parent collection; null for the two group parents. */
  parent: string | null;
  sort_order: number;
}

/** Every rule collection, parents first. */
export const AUTO_RULES: readonly AutoRule[] = [
  { rule_key: AUTO_RULE_BRANDS, parent: null, sort_order: 0 },
  { rule_key: 'brand:roly', parent: AUTO_RULE_BRANDS, sort_order: 0 },
  { rule_key: 'brand:stamina', parent: AUTO_RULE_BRANDS, sort_order: 1 },
  { rule_key: AUTO_RULE_AUDIENCE, parent: null, sort_order: 1 },
  { rule_key: 'audience:men', parent: AUTO_RULE_AUDIENCE, sort_order: 0 },
  { rule_key: 'audience:women', parent: AUTO_RULE_AUDIENCE, sort_order: 1 },
  { rule_key: 'audience:unisex', parent: AUTO_RULE_AUDIENCE, sort_order: 2 },
  { rule_key: 'audience:kids', parent: AUTO_RULE_AUDIENCE, sort_order: 3 },
];

/** Collection names per language, by rule key. */
export const AUTO_COLLECTION_NAMES: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  sv: {
    brands: 'Varumärken',
    'brand:roly': 'Roly',
    'brand:stamina': 'Stamina',
    audience: 'Målgrupp',
    'audience:men': 'Herr',
    'audience:women': 'Dam',
    'audience:unisex': 'Unisex',
    'audience:kids': 'Barn',
  },
  en: {
    brands: 'Brands',
    'brand:roly': 'Roly',
    'brand:stamina': 'Stamina',
    audience: 'Audience',
    'audience:men': 'Men',
    'audience:women': 'Women',
    'audience:unisex': 'Unisex',
    'audience:kids': 'Kids',
  },
};

/** Name of a rule collection in the store's language (English otherwise). */
export function autoCollectionName(locale: string, ruleKey: string): string {
  const lang = Object.hasOwn(AUTO_COLLECTION_NAMES, languageOf(locale))
    ? languageOf(locale)
    : NAME_FALLBACK_LANGUAGE;
  const names = AUTO_COLLECTION_NAMES[lang];
  return Object.hasOwn(names, ruleKey) ? names[ruleKey] : ruleKey;
}

/**
 * Supplier gender code -> audience. Codes seen in the production catalogue
 * (2026-12-10): HO (hombre, 149 models), MU (mujer, 78), UN (unisex, 1636).
 * Any other code links no audience collection and raises GENDER_UNMAPPED
 * once per code.
 */
export const GENDER_CODE_MAP: Readonly<Record<string, AudienceKey>> = {
  HO: 'men',
  MU: 'women',
  UN: 'unisex',
};

// -- Ledger columns stage B reads (section 2, R14) ----------------------------
// No cost column, no price column, no EAN: those are not named here and the
// two price columns are left out of every read by the global omit as well.

export const LEDGER_MODEL_SELECT = {
  id: true,
  supplier_code: true,
  model_id: true,
  origin: true,
  gender: true,
  family: true,
  state: true,
  missing_count: true,
  source_hash: true,
  variant_count: true,
  last_seen_run_id: true,
  raw: true,
  product_id: true,
  applied_hash: true,
  applied: true,
  locks: true,
  applied_at: true,
  last_apply_run_id: true,
  last_apply_action: true,
} as const satisfies Prisma.SupplierModelSelect;

export const LEDGER_VARIANT_SELECT = {
  id: true,
  supplier_sku: true,
  model_code: true,
  color_code: true,
  size_code: true,
  state: true,
  source_hash: true,
  last_seen_run_id: true,
  raw: true,
  variant_id: true,
  sync_deactivated: true,
} as const satisfies Prisma.SupplierVariantSelect;

export const LEDGER_CATEGORY_SELECT = {
  id: true,
  supplier_cat_id: true,
  parent_cat_id: true,
  name_src: true,
  brand: true,
  sort_order: true,
  state: true,
  creator_category_id: true,
  mode: true,
  applied_hash: true,
} as const satisfies Prisma.SupplierCategoryMapSelect;

export const LEDGER_AUTO_COLLECTION_SELECT = {
  id: true,
  rule_key: true,
  creator_category_id: true,
  applied_hash: true,
} as const satisfies Prisma.SupplierAutoCollectionSelect;
