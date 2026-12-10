import type { Prisma } from '@prisma/client';
import type { RunCursor } from '../runs/run-state';
import type {
  ApplyOptions,
  ImageMode,
  IssueLevel,
  UntranslatedPolicy,
} from '../supplier-sync.constants';
import {
  categoryModeOf,
  FIELD_GROUPS,
  SHOP_PRODUCT_STATUSES,
  type LEDGER_AUTO_COLLECTION_SELECT,
  type LEDGER_CATEGORY_SELECT,
  type LEDGER_MODEL_SELECT,
  type LEDGER_VARIANT_SELECT,
  type ApplyGuardCode,
  type ApplyIssueCode,
  type ApplyStage,
  type AudienceKey,
  type CategoryMode,
  type FieldGroup,
  type LastApplyAction,
  type LedgerModelState,
  type ModelAction,
  type ShopProductStatus,
} from './apply.constants';

/*
 * Contracts of the import writer (plans/namez-business/PHASE2-DESIGN.md).
 * One file every part codes against:
 *
 *   1. ledger views     what stage B reads of the ledger (section 2)
 *   2. stored state     SupplierModel.applied / .locks (section 4)
 *   3. settings         what one run plans and writes with
 *   4. shop state       the shop rows of a batch, as read
 *   5. prices           the PriceResolver seam (phase 3 binds the real one)
 *   6. collections      state, plan and index of the collections stage
 *   7. model plan       the diff of one model (section 5.1)
 *   8. write results    what a writer answers
 *   9. ports            the abstract classes the executor calls
 *  10. cursor, preview and report blocks
 *
 * The ports are abstract classes, not interfaces, so they can be Nest
 * injection tokens: the executor injects `ApplyPlanner`, the runner module
 * binds it with `{ provide: ApplyPlanner, useClass: ModelPlanner }`. Import
 * them as values (not `import type`) where they are injected.
 *
 * Money: no type here carries a cost. A sale price appears only as a decimal
 * string in a create object or a ModelPrice; it never goes into an issue, a
 * preview, a report or a log.
 */

// =============================================================================
// 1. Ledger views (section 2)
// =============================================================================

/** Text of one model in one source language, as the connector stored it. */
export interface LedgerModelText {
  /** The model name as sent. */
  title_src?: string | null;
  description?: string | null;
  composition?: string | null;
  /** Names of the family and the gender (the codes are columns). */
  family?: string | null;
  gender?: string | null;
}

/**
 * The keys of SupplierModel.raw stage B may read. Stored JSON: every key may
 * be absent or of another type on an old row, so a reader checks what it
 * uses. Keys not named here (observations, measures, taric, ...) are not
 * read by the import.
 */
export interface LedgerModelRaw {
  /** By source language, e.g. 'en-GB'. */
  text?: Record<string, LedgerModelText | undefined>;
  images_by_kind?: {
    model?: string[];
    child?: string[];
    details?: string[];
    views?: string[];
    other?: string[];
  };
  /** Flat gallery: model, views, details, other, child. */
  images?: string[];
  category_ids?: string[];
  /** Null when the rows of the model disagree. */
  is_for_children?: boolean | null;
  children_mixed?: boolean;
  /** Every variant is an outlet item / is out of the catalogue. */
  outlet?: boolean | null;
  uncatalog?: boolean | null;
}

export interface LedgerVariantText {
  /** The colour name as sent. */
  color_src?: string | null;
  size?: string | null;
}

/** The keys of SupplierVariant.raw stage B may read. No amount is among them. */
export interface LedgerVariantRaw {
  text?: Record<string, LedgerVariantText | undefined>;
  color_hex?: string | null;
  color_hex2?: string | null;
  /** The variant's own picture (a supplier address). */
  image?: string | null;
  outlet?: boolean | null;
  uncatalog?: boolean | null;
  moq?: number | null;
  step_qty?: number | null;
}

/** One SupplierModel row as stage B sees it (LEDGER_MODEL_SELECT). */
export interface LedgerModelView {
  id: string;
  /** Model code with its family code: the key. */
  supplier_code: string;
  model_id: string | null;
  /** 'roly' | 'stamina' | null. */
  origin: string | null;
  /** Gender code. */
  gender: string | null;
  /** Family code. */
  family: string | null;
  /**
   * 'ACTIVE' | 'MISSING' | 'ARCHIVED' | 'EXCLUDED'. A fetch that sees the
   * model writes 'ACTIVE' again, so an exclusion or an archive is read from
   * `applied`, not from here (effectiveModelState).
   */
  state: string;
  missing_count: number;
  source_hash: string;
  variant_count: number;
  /** The run that last saw the model at the supplier. */
  last_seen_run_id: string | null;
  raw: LedgerModelRaw;
  /** The shop product written for the model; its row may be gone. */
  product_id: string | null;
  applied_hash: string | null;
  applied: AppliedState | null;
  locks: ModelLocks | null;
  applied_at: Date | null;
  last_apply_run_id: string | null;
  last_apply_action: string | null;
  /**
   * Phase 8 (a), set by the text overlay (apply/text-overlay.ts) only when
   * the run carries `translation`. 'complete': the target-language text of
   * every field was laid over `raw.text[target]`. 'held': the product is
   * already in the target language but a field is not usable now: keep the
   * stored text and option values (never back to the source language;
   * issue TRANSLATION_PENDING). 'untranslated': no complete target text,
   * the model is written in `text_lang_fallback` (or skipped). Absent: no
   * overlay ran, phase 2 behaviour.
   */
  text_status?: TextOverlayStatus;
}

/** LedgerModelView.text_status (phase 8 (a)). */
export type TextOverlayStatus = 'complete' | 'held' | 'untranslated';

/** One SupplierVariant row as stage B sees it (LEDGER_VARIANT_SELECT). */
export interface LedgerVariantView {
  id: string;
  /** Item code: the key. */
  supplier_sku: string;
  model_code: string;
  color_code: string | null;
  size_code: string | null;
  /** 'ACTIVE' | 'MISSING'. */
  state: string;
  source_hash: string;
  last_seen_run_id: string | null;
  raw: LedgerVariantRaw;
  /** The shop variant written for the row; its row may be gone. */
  variant_id: string | null;
  /** True when the import, not the owner, set the shop variant inactive. */
  sync_deactivated: boolean | null;
}

/** One SupplierCategoryMap row (LEDGER_CATEGORY_SELECT). */
export interface LedgerCategoryView {
  id: string;
  supplier_cat_id: string;
  parent_cat_id: string | null;
  /** {<lang>: name}. */
  name_src: Record<string, string | null | undefined>;
  brand: string | null;
  sort_order: number | null;
  /** 'ACTIVE' | 'MISSING'. A missing category keeps its collection. */
  state: string;
  creator_category_id: string | null;
  mode: CategoryMode;
  applied_hash: string | null;
}

/** One SupplierAutoCollection row (LEDGER_AUTO_COLLECTION_SELECT). */
export interface LedgerAutoCollectionView {
  id: string;
  rule_key: string;
  creator_category_id: string | null;
  applied_hash: string | null;
}

/** The rows as Prisma returns them for the four selects (JSON untyped). */
export type LedgerModelRow = Prisma.SupplierModelGetPayload<{
  select: typeof LEDGER_MODEL_SELECT;
}>;
export type LedgerVariantRow = Prisma.SupplierVariantGetPayload<{
  select: typeof LEDGER_VARIANT_SELECT;
}>;
export type LedgerCategoryRow = Prisma.SupplierCategoryMapGetPayload<{
  select: typeof LEDGER_CATEGORY_SELECT;
}>;
export type LedgerAutoCollectionRow = Prisma.SupplierAutoCollectionGetPayload<{
  select: typeof LEDGER_AUTO_COLLECTION_SELECT;
}>;

// -- Ledger rows as a fixture file holds them (testing/pilot-30) --------------
// The columns of the section 2 contract and nothing else: no id, no apply
// column, no cost, no price, no EAN. A seed helper adds connection, store and
// run ids and a `cost_currency`.

export interface LedgerSeedModel {
  supplier_code: string;
  model_id: string | null;
  origin: string | null;
  gender: string | null;
  family: string | null;
  state: 'ACTIVE' | 'MISSING';
  missing_count: number;
  source_hash: string;
  variant_count: number;
  raw: LedgerModelRaw;
}

export interface LedgerSeedVariant {
  supplier_sku: string;
  model_code: string;
  color_code: string | null;
  size_code: string | null;
  state: 'ACTIVE' | 'MISSING';
  source_hash: string;
  raw: LedgerVariantRaw;
}

export interface LedgerSeedCategory {
  supplier_cat_id: string;
  parent_cat_id: string | null;
  name_src: Record<string, string | null>;
  brand: string | null;
  sort_order: number | null;
  state: 'ACTIVE' | 'MISSING';
  source_hash: string;
}

/** Shape of `pilot-30.ledger.json`. */
export interface LedgerSeedFile {
  /** Source languages the text of the rows is in, first = default. */
  langs: string[];
  models: LedgerSeedModel[];
  variants: LedgerSeedVariant[];
  categories: LedgerSeedCategory[];
}

// =============================================================================
// 2. Stored state: SupplierModel.applied and SupplierModel.locks (section 4)
// =============================================================================

/** Why a model is left out of the import. */
export interface AppliedExcluded {
  /** 'owner': the exclude action. 'product_deleted': its product was deleted. */
  reason: 'owner' | 'product_deleted';
  /** The apply run that recorded it; null for the owner's action. */
  run_id: string | null;
}

/** Why the import archived a product. */
export interface AppliedArchived {
  /** 'missing': not sold any more. 'no_active_variant': nothing left to order. */
  reason: 'missing' | 'no_active_variant';
  run_id: string;
}

/** What the import last wrote to the product of a model. */
export interface AppliedProduct {
  /** Source language the text and the option values were written in. */
  text_lang: string;
  /**
   * sha256 of each managed field AS WRITTEN. A stored value that no longer
   * hashes to its entry was edited by the owner. A group never written has
   * no entry.
   */
  fields: Partial<Record<'title' | 'description' | 'brand' | 'mpn', string>>;
  /** The status the import last wrote. A different stored status is the owner's. */
  status: ShopProductStatus;
  /** Set while the import holds the product archived: the status before. */
  status_before_archive: ShopProductStatus | null;
  archived: AppliedArchived | null;
  /** Option names as written (the keys of every variant's `options`). */
  option_names: { color: string | null; size: string | null };
  /**
   * Option values as written, by supplier code: {color: {<colour code>:
   * value}, size: {<size code>: value}}. The base of a value rename.
   */
  option_values: {
    color: Record<string, string>;
    size: Record<string, string>;
  };
  /** Collection ids the import linked (it removes only these). */
  links: string[];
  /** Import links the owner removed: never added again. */
  links_dropped: string[];
  image_mode: ImageMode;
  /**
   * Distinct whole-read runs (at most ARCHIVE_MISSING_COUNT, newest last)
   * that found no active variant; reset when one is active again.
   */
  no_active_runs: string[];
  /** A reviewed translation was applied (phase 8 sets it; false until then). */
  translated: boolean;
  /**
   * Phase 8 (a), optional: the revision of the target-language text written
   * (translate/translate.types.ts, ResolvedModelText.rev) and where it came
   * from. Absent on products written without the overlay.
   */
  text_rev?: string;
  text_origin?: TextOrigin;
}

/** AppliedProduct.text_origin: the supplier's own target-language text, or a mix with the source language (never machine-made in branch (a)). */
export type TextOrigin = 'supplier' | 'mixed';

/**
 * SupplierModel.applied.
 *
 * The design lists the keys of `product` at the top level. They are nested
 * so that a model without a product can still carry `excluded`: the ledger
 * `state` column cannot hold an exclusion durably, because every fetch that
 * sees the model writes 'ACTIVE' again (runs/ledger-writer.ts, not edited).
 */
export interface AppliedState {
  v: 1;
  /** Durable exclusion mark; absent or null = not excluded. */
  excluded?: AppliedExcluded | null;
  /** Null while no product was ever written for the model. */
  product: AppliedProduct | null;
}

export interface LockEntry {
  /** ISO time the lock was recorded (set by the writer, not the planner). */
  at: string;
  run_id: string;
}

/** SupplierModel.locks: field groups found edited by the owner. */
export type ModelLocks = Partial<Record<FieldGroup, LockEntry>>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const textOf = (v: unknown): string | null =>
  typeof v === 'string' && v ? v : null;
const textList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const statusOf = (v: unknown): ShopProductStatus | null =>
  typeof v === 'string' &&
  (SHOP_PRODUCT_STATUSES as readonly string[]).includes(v)
    ? (v as ShopProductStatus)
    : null;

function textMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  if (!isObject(v)) return out;
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === 'string') out[k] = x;
  }
  return out;
}

function readAppliedProduct(v: unknown): AppliedProduct | null {
  if (!isObject(v)) return null;
  const text_lang = textOf(v.text_lang);
  const status = statusOf(v.status);
  if (text_lang === null || status === null) return null;
  const names = isObject(v.option_names) ? v.option_names : {};
  const values = isObject(v.option_values) ? v.option_values : {};
  const archived = isObject(v.archived) ? v.archived : null;
  const archivedRun = archived ? textOf(archived.run_id) : null;
  return {
    text_lang,
    fields: textMap(v.fields),
    status,
    status_before_archive: statusOf(v.status_before_archive),
    archived:
      archived && archivedRun
        ? {
            reason:
              archived.reason === 'no_active_variant'
                ? 'no_active_variant'
                : 'missing',
            run_id: archivedRun,
          }
        : null,
    option_names: { color: textOf(names.color), size: textOf(names.size) },
    option_values: {
      color: textMap(values.color),
      size: textMap(values.size),
    },
    links: textList(v.links),
    links_dropped: textList(v.links_dropped),
    image_mode: v.image_mode === 'supplier_url' ? 'supplier_url' : 'none',
    no_active_runs: textList(v.no_active_runs),
    translated: v.translated === true,
    // Phase 8 (a): only when stored, so a product written without the
    // overlay reads exactly as before.
    ...(textOf(v.text_rev) ? { text_rev: textOf(v.text_rev)! } : {}),
    ...(v.text_origin === 'supplier' || v.text_origin === 'mixed'
      ? { text_origin: v.text_origin }
      : {}),
  };
}

/**
 * SupplierModel.applied as stored -> the typed state. Lenient, never throws:
 * anything unreadable is null ("nothing written, not excluded").
 */
export function readApplied(raw: unknown): AppliedState | null {
  if (!isObject(raw) || raw.v !== 1) return null;
  const ex = isObject(raw.excluded) ? raw.excluded : null;
  return {
    v: 1,
    excluded: ex
      ? {
          reason: ex.reason === 'product_deleted' ? 'product_deleted' : 'owner',
          run_id: textOf(ex.run_id),
        }
      : null,
    product: readAppliedProduct(raw.product),
  };
}

/** SupplierModel.locks as stored -> the typed locks (unknown groups dropped). */
export function readLocks(raw: unknown): ModelLocks | null {
  if (!isObject(raw)) return null;
  const out: ModelLocks = {};
  for (const group of FIELD_GROUPS) {
    const e = raw[group];
    if (!isObject(e)) continue;
    const at = textOf(e.at);
    const run_id = textOf(e.run_id);
    if (at && run_id) out[group] = { at, run_id };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * The state the models screen and the planner go by: an exclusion mark wins
 * over the column, an archive the import holds comes next, else the column.
 */
export function effectiveModelState(
  state: string,
  applied: AppliedState | null,
): LedgerModelState {
  if (applied?.excluded || state === 'EXCLUDED') return 'EXCLUDED';
  if (applied?.product?.archived || state === 'ARCHIVED') return 'ARCHIVED';
  return state === 'MISSING' ? 'MISSING' : 'ACTIVE';
}

export function toLedgerModelView(row: LedgerModelRow): LedgerModelView {
  return {
    ...row,
    raw: (isObject(row.raw) ? row.raw : {}) as LedgerModelRaw,
    applied: readApplied(row.applied),
    locks: readLocks(row.locks),
  };
}

export function toLedgerVariantView(row: LedgerVariantRow): LedgerVariantView {
  return {
    ...row,
    raw: (isObject(row.raw) ? row.raw : {}) as LedgerVariantRaw,
  };
}

export function toLedgerCategoryView(
  row: LedgerCategoryRow,
): LedgerCategoryView {
  return {
    ...row,
    name_src: (isObject(row.name_src) ? row.name_src : {}) as Record<
      string,
      string | null | undefined
    >,
    mode: categoryModeOf(row.mode),
  };
}

// =============================================================================
// 3. Settings of one run
// =============================================================================

/**
 * Who a write belongs to. Built once per run by the executor, from the run
 * row and from reads under the run's store; every writer scopes its
 * statements with it.
 */
export interface WriteScope {
  run_id: string;
  /** RunClaimService.owner(): the claim every transaction re-checks. */
  owner: string;
  connection_id: string;
  /** Connector registry key, the middle part of every reference ('roly'). */
  connector_key: string;
  store_id: string;
  /** Creator of the run's store: every shop row is written under it. */
  creator_id: string;
  /** The store's primary locale as the shop stores it ('sv'). */
  primary_locale: string;
}

/**
 * Everything the planner needs besides the rows. Plain data, built by the
 * executor from `options.queued` of the run (never from the live connection
 * row) and from reads of the store.
 */
export interface ApplySettings {
  scope: WriteScope;
  options: ApplyOptions;
  /** Source language whose text is written ('sv-SE', else the first queued). */
  text_lang: string;
  /** `text_lang` is the store's primary language (a ready model needs it). */
  text_lang_is_primary: boolean;
  /** Product.category_id of every created product. */
  platform_category_id: string;
  /** The connection leaves outlet items out: such a variant is inactive. */
  exclude_outlet: boolean;
  /**
   * The whole production read the run writes from. A ledger row counts as
   * "at the supplier" only when this run saw it last (R2); any other row is
   * treated as missing, whatever its state says.
   */
  ledger_run_id: string;
  /**
   * Archiving is allowed: production data, the read above finished its
   * MISSING sweep, the model list was not short (R1). False: no ARCHIVE is
   * planned, whatever the counters say.
   */
  archive_allowed: boolean;
  /**
   * A row the read did not see counts as gone at the supplier: true only when
   * the read finished its MISSING sweep, which means it is comparable with
   * the whole read before it (R1). False (the first read after a change of
   * brand, outlet choice or environment): a row that read did not see says
   * nothing, so no variant is switched off for it.
   */
  absence_trusted: boolean;
  /**
   * Image mode 'supplier_url' passed its limits IN CODE (allowlist of at
   * most IMAGE_PILOT_MAX_MODELS, store not LIVE). False: no image is planned
   * even when the option asks for it (R12).
   */
  images_allowed: boolean;
  /** Host suffixes an image address must end with (https only). */
  media_host_suffixes: string[];
  /**
   * Phase 8 (a), optional (absent = phase 2 behaviour): when the run's
   * queued settings carry `translation`, `text_lang` is its target
   * ('sv-SE') and this is its source ('en-GB'): a model whose view is
   * 'untranslated' is created in this language, as an unready draft.
   */
  text_lang_fallback?: string | null;
  /** Phase 8 (a): what happens to an 'untranslated' model on create. */
  untranslated?: UntranslatedPolicy;
  /**
   * Phase 8 (a), optional: curated collection names by supplier category id
   * (own keys, cleaned), set only with an active text context whose
   * connector and target language have a curated list. A listed category is
   * named from here before the supplier's own name. Absent: no change.
   */
  category_names?: Readonly<Record<string, string>> | null;
}

// =============================================================================
// 4. Shop state of a batch
// =============================================================================

/** One entry of Product.variant_option_config; unknown keys are the dashboard's. */
export interface OptionConfigEntry {
  name: string;
  style?: string;
  values: string[];
  colorMap?: Record<string, string>;
  dualColorMap?: Record<string, [string, string]>;
  imageMap?: Record<string, string>;
  [key: string]: unknown;
}
export type OptionConfig = OptionConfigEntry[];

export interface ShopVariant {
  id: string;
  external_ref: string | null;
  /** {<option name>: <value>} as stored (untrusted JSON). */
  options: unknown;
  is_active: boolean;
  /** Decimal as text; read only by the readiness rule ("price above zero"). */
  price_adjustment: string;
}

export interface ShopTranslation {
  locale: string;
  title: string;
  description: string;
  slug: string;
}

export interface ShopImage {
  id: string;
  url: string;
  variant_id: string | null;
  sort_order: number;
}

/** A product of the run's creator with what the planner compares. */
export interface ShopProduct {
  id: string;
  external_ref: string | null;
  status: ShopProductStatus;
  brand: string | null;
  mpn: string | null;
  /** Decimal as text; read only by the readiness rule. */
  base_price: string;
  /** As stored (untrusted JSON; an array of entries when the import wrote it). */
  variant_option_config: unknown;
  primary_creator_category_id: string | null;
  /** The translation in the store's primary locale; null when it is gone. */
  translation: ShopTranslation | null;
  variants: ShopVariant[];
  /** creator_category_id of every link of the product. */
  link_ids: string[];
  /** Only read when the run plans images. */
  images: ShopImage[];
}

/** What the shop reader is asked for: one entry per model of the batch. */
export interface ShopReadKey {
  supplier_code: string;
  /** SupplierModel.product_id, may point at a deleted row. */
  product_id: string | null;
}

/**
 * Shop rows of one batch, read under the scope's creator.
 *
 * `by_code` holds, per supplier code, the product that carries the model's
 * reference; when no product does, the product whose id is the ledger's
 * `product_id` (still under the same creator). No entry = no such product.
 * So for the planner: ledger product_id set and no entry -> the owner
 * deleted the product; entry with another id than the ledger's -> adoption.
 */
export interface ShopState {
  by_code: Map<string, ShopProduct>;
  /** Statements the read took (the budget of section 14 counts them). */
  statements: number;
}

// =============================================================================
// 5. Prices: the seam phase 3 binds (section 0, "Price")
// =============================================================================

export interface VariantPrice {
  /** Decimal as text, at most two places. */
  price_adjustment: string;
  /** The resolver wants the variant inactive (no usable price). */
  hide: boolean;
}

export interface ModelPrice {
  /** False: no price is known; the product is created with 0 and stays a draft. */
  priced: boolean;
  /** Decimal as text, at most two places. */
  base_price: string;
  /** By item code. A missing entry = adjustment '0', not hidden. */
  variants: Map<string, VariantPrice>;
}

export interface PriceRequest {
  supplier_code: string;
  supplier_skus: string[];
}

/** The price of a model nobody priced (what phase 2 always answers). */
export const NO_MODEL_PRICE: Readonly<ModelPrice> = Object.freeze({
  priced: false,
  base_price: '0',
  variants: new Map<string, VariantPrice>(),
});

/**
 * Sale prices of the models of one batch, by supplier code; a missing entry
 * is NO_MODEL_PRICE. Phase 2 binds `NoPriceResolver`, which reads nothing.
 * The phase 3 implementation is the ONLY place that may select the ledger's
 * price base column. Prices are used at CREATE only: the import never
 * rewrites a price (REPRICE owns that from phase 3).
 */
export abstract class PriceResolver {
  abstract resolve(
    scope: WriteScope,
    models: PriceRequest[],
  ): Promise<Map<string, ModelPrice>>;
}

// =============================================================================
// 6. Collections (section 3.6)
// =============================================================================

/** A collection of the run's creator the collections stage looks at. */
export interface ShopCollection {
  id: string;
  external_ref: string | null;
  parent_id: string | null;
  slug: string;
  /** Name in the store's primary locale; null without that translation. */
  name: string | null;
}

/**
 * Everything the collection rules plan from: the whole category map and the
 * rule rows of the connection, and the creator's collections that either
 * carry a reference of this connector or are named by one of those rows.
 * An id a row names but `shop` does not hold is a deleted collection.
 */
export interface CollectionState {
  categories: LedgerCategoryView[];
  auto: LedgerAutoCollectionView[];
  /** By collection id. */
  shop: Map<string, ShopCollection>;
}

export type CollectionAction =
  /** Insert the collection and its primary-locale name. */
  | 'CREATE'
  /** Rewrite name and / or parent (only what `set` names). */
  | 'UPDATE'
  /** The collection exists under its reference; only the ledger row is repaired. */
  | 'ADOPT'
  /** Nothing to write. */
  | 'NONE';

/** One collection the import owns (a rule collection or an AUTO category). */
export interface CollectionPlanItem {
  kind: 'auto' | 'category';
  /** Rule key, or supplier category id. */
  key: string;
  /** Id of the ledger row (SupplierAutoCollection / SupplierCategoryMap); null: the rule row is created. */
  ledger_id: string | null;
  external_ref: string;
  action: CollectionAction;
  /** The existing collection; null for CREATE. */
  creator_category_id: string | null;
  /** Reference of the parent collection, an earlier item of the plan; null = root. */
  parent_ref: string | null;
  /** 0..COLLECTION_MAX_DEPTH. */
  depth: number;
  /** Name in the primary locale, cleaned and bounded. */
  name: string;
  /** Base of the slug (CREATE only; the writer makes it unique, then it is fixed). */
  slug_base: string;
  sort_order: number;
  /**
   * UPDATE only: what to rewrite. A field is named only while the stored
   * value still equals what the import last wrote (the row's applied_hash).
   */
  set?: { name?: boolean; parent?: boolean };
  /** Hash of name + parent reference to store on the ledger row. */
  applied_hash: string;
}

/** Where the products of one supplier category or rule are linked. */
export interface CollectionTarget {
  source: 'auto' | 'category';
  /** Rule key, or supplier category id. */
  key: string;
  /**
   * Reference of the import's own collection the links go to: the category's
   * own, or its nearest ancestor at the deepest level when it is too deep.
   * Null for a MAPPED category.
   */
  external_ref: string | null;
  /** MAPPED: the owner's collection. Otherwise the id when it exists already. */
  creator_category_id: string | null;
  /** Order used to pick a product's primary collection (lowest first, then key). */
  sort_order: number;
}

export interface CollectionPlan {
  /** Parents first. Holds every owned collection, also those with action NONE. */
  items: CollectionPlanItem[];
  /**
   * One per rule and per supplier category that links somewhere. An IGNORED
   * category, a MAPPED one whose collection is gone and a category without a
   * usable name have no target.
   */
  targets: CollectionTarget[];
  issues: PlanIssue[];
}

/** Collection ids resolved for the planner. */
export interface CollectionIndex {
  /** Supplier category id -> where its products are linked. */
  by_category: Map<string, { creator_category_id: string; sort_order: number }>;
  /** Rule key -> collection id. */
  by_rule: Map<string, string>;
}

export interface CollectionApplyResult {
  index: CollectionIndex;
  created: number;
  updated: number;
  adopted: number;
  /** A collection visible on the storefront was created or changed. */
  public_changed: boolean;
  statements: number;
  issues: PlanIssue[];
}

/** What a model's rules say about its audience (collection-rules). */
export interface AudienceDecision {
  keys: AudienceKey[];
  /** The gender code no entry of GENDER_CODE_MAP covers; null when mapped or absent. */
  unmapped_code: string | null;
}

// =============================================================================
// 7. The plan of one model (section 5.1)
// =============================================================================

export interface PlanIssue {
  level: IssueLevel;
  code: ApplyIssueCode;
  /** Model code, item code or supplier category id. Never free text. */
  ref: string | null;
  /** Field group or field name the issue is about. */
  field?: string;
  /**
   * Fixed text written by the code: codes, counts and field names only.
   * Never a price, never supplier text, never a credential.
   */
  message: string;
}

/** Product columns of a first import. `creator_id` comes from the scope. */
export interface ProductCreate {
  external_ref: string;
  category_id: string;
  product_type: 'TRADITIONAL';
  /** Decimal as text ('0' in phase 2). */
  base_price: string;
  track_inventory: true;
  brand: string | null;
  mpn: string | null;
  variant_option_config: OptionConfig;
  status: 'DRAFT';
  /** A collection id of `links.add`, or null. */
  primary_creator_category_id: string | null;
}

/** Product columns a later run may write. */
export interface ProductManaged {
  brand: string | null;
  mpn: string | null;
  status: ShopProductStatus;
}

export interface TextCreate {
  /** The store's primary locale. */
  locale: string;
  title: string;
  /** Safe HTML built by the planner: every supplier character escaped. */
  description: string;
  /** `<slugified name>-<model code>` in lower case; the writer makes it unique. */
  slug_base: string;
}

export interface TextManaged {
  title: string;
  description: string;
}

export interface VariantCreate {
  supplier_sku: string;
  external_ref: string;
  /** {<colour option name>: value, <size option name>: value}. */
  options: Record<string, string>;
  /** Decimal as text ('0' in phase 2). */
  price_adjustment: string;
  is_active: boolean;
  /** Stored on the ledger row: true when created inactive by the import. */
  sync_deactivated: boolean;
  /** The ledger row named a shop variant that is gone (VARIANT_RECREATED). */
  recreated: boolean;
}

/** An existing shop variant and the ledger row it belongs to. */
export interface VariantRef {
  variant_id: string;
  supplier_sku: string;
}

/** A rename of value keys of one option (section 5.3, renameOptionValues). */
export interface OptionRename {
  /** Option name as stored today. */
  option: string;
  /** New option name; absent = the name stays. */
  option_to?: string;
  /** {<old value>: <new value>}; an old value not named stays. */
  map: Record<string, string>;
}

export interface ImageCreate {
  url: string;
  sort_order: number;
  is_featured: boolean;
}

/** What the planner asks to store on the SupplierModel row. Absent = unchanged. */
export interface LedgerModelUpdate {
  state?: LedgerModelState;
  /** The whole next value of the column. */
  applied?: AppliedState;
  applied_hash?: string | null;
  /** Lock groups to drop (the owner's value equals the supplier's again). */
  locks_clear?: FieldGroup[];
}

/** One side of a preview sample. Never a price. */
export interface ModelSnapshot {
  title: string | null;
  status: ShopProductStatus;
  variants: number;
  active_variants: number;
  /** First PREVIEW_SAMPLE_VALUES values of each option. */
  colors: string[];
  sizes: string[];
  links: number;
}

export interface ModelPlan {
  supplier_code: string;
  action: ModelAction;
  /**
   * The writer must run a transaction for this plan. False for UNCHANGED and
   * for a SKIP that changes nothing; such a model only gets its outcome
   * marked (ApplyProductWriter.markOutcomes).
   */
  write: boolean;
  /** Why a SKIP was planned. */
  skip_reason?: ApplyIssueCode;
  /**
   * The existing product the plan is about; null for CREATE and for a model
   * without a product. For an adoption it differs from the ledger's id and
   * the writer stores it.
   */
  product_id: string | null;
  product?: { create?: ProductCreate; set?: Partial<ProductManaged> };
  text?: { create?: TextCreate; set?: Partial<TextManaged> };
  variants: {
    create: VariantCreate[];
    /** Set active, and `sync_deactivated = false` on the ledger row. */
    activate: VariantRef[];
    /** Set inactive, and `sync_deactivated = true` on the ledger row. */
    deactivate: VariantRef[];
    /** Only the ledger row's `variant_id` is repaired. */
    relink: VariantRef[];
  };
  /** The whole merged config, when it changes (already validated). */
  option_config?: OptionConfig;
  /** Executed first, inside the same transaction. */
  option_renames?: OptionRename[];
  /** Only with image mode 'supplier_url'; `remove_ids` are import-owned rows. */
  images?: { create: ImageCreate[]; remove_ids: string[] };
  /** Collection ids; never a pending id in an apply. */
  links: { add: string[]; remove: string[] };
  /**
   * The status goes to PUBLISHED: the writer releases the redirects that
   * shadow the product path, as the dashboard's publish does. Never true in
   * phase 2 (no model is ready without a price).
   */
  publish?: boolean;
  /** Field groups found edited by the owner in this run. */
  locks_new: FieldGroup[];
  ledger: LedgerModelUpdate;
  issues: PlanIssue[];
  /** For the dry run's samples. `before` is null without a product. */
  preview: { before: ModelSnapshot | null; after: ModelSnapshot | null };
}

/** Input of the planner for one model. Plain data: no client, no clock. */
export interface PlanInput {
  model: LedgerModelView;
  /** Every ledger variant of the model, missing ones included. */
  variants: LedgerVariantView[];
  /** ShopState.by_code entry of the model, or null. */
  shop: ShopProduct | null;
  /** The resolver's answer, or NO_MODEL_PRICE. */
  price: ModelPrice;
  collections: CollectionIndex;
  settings: ApplySettings;
}

// =============================================================================
// 8. Write results and errors
// =============================================================================

export type ModelWriteResult =
  | {
      ok: true;
      supplier_code: string;
      /** The action as written (the plan's). */
      action: ModelAction;
      product_id: string | null;
      /** PUBLISHED before / after the write: the listing index goes by them. */
      was_listed: boolean;
      is_listed: boolean;
      /** Something the storefront shows changed (a listed product, its links). */
      public_changed: boolean;
      statements: number;
      /** Duration of the transaction. */
      ms: number;
      /** Issues the writer found itself (SLUG_COLLISION, ...). */
      issues: PlanIssue[];
    }
  | {
      ok: false;
      supplier_code: string;
      /**
       * WRITE_LOCK_TIMEOUT: lock or statement timeout, serialisation failure
       * or deadlock: nothing was written, the caller may try once more.
       * WRITE_FAILED: anything else; nothing was written.
       */
      code: 'WRITE_LOCK_TIMEOUT' | 'WRITE_FAILED';
      /** Class name of the error only (a message could carry row data). */
      error_name: string;
      ms: number;
    };

/** The run row is no longer RUNNING under this runner: nothing was written. */
export class ApplyRunLostError extends Error {
  constructor() {
    super('The run is no longer owned by this runner');
    this.name = 'ApplyRunLostError';
  }
}

/** A write named a row that was not read under the scope's creator. */
export class ApplyOwnershipError extends Error {
  constructor(kind: string) {
    // The kind of row only: never an id of another store.
    super(`Refused to write a ${kind} that was not read under the run's store`);
    this.name = 'ApplyOwnershipError';
  }
}

/** A transaction gave up on a lock or a timeout: nothing was written. */
export class ApplyLockTimeoutError extends Error {
  constructor() {
    super('The transaction gave up waiting for a lock');
    this.name = 'ApplyLockTimeoutError';
  }
}

// =============================================================================
// 9. Ports: what the executor calls
// =============================================================================

/**
 * One writing transaction with the rules of section 6:
 *   `SET LOCAL lock_timeout` / `statement_timeout` (TX_* constants), Prisma
 *   options TX_TIMEOUT_MS / TX_MAX_WAIT_MS, then the claim check (the run row
 *   is RUNNING and claimed by `scope.owner`, by one conditional update whose
 *   count must be 1), then `fn`.
 * Throws ApplyRunLostError when the claim is gone, ApplyLockTimeoutError for
 * a lock timeout, statement timeout, serialisation failure or deadlock; any
 * other error passes through. Never retries.
 */
export abstract class ApplyTxRunner {
  abstract run<T>(
    scope: WriteScope,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T>;
}

/** Pure rules of the collections stage and of a model's links. */
export abstract class ApplyCollectionRules {
  /** Which collections the import owns, what to write, where links go. */
  abstract planCollections(
    state: CollectionState,
    settings: ApplySettings,
  ): CollectionPlan;
  /**
   * The index of a plan nobody wrote (dry run): existing ids, and
   * pendingCollectionId(reference) for a collection the plan would create.
   */
  abstract previewIndex(plan: CollectionPlan): CollectionIndex;
  /** Brand rule key of a model; null when its origin has no rule. */
  abstract brandRule(model: LedgerModelView): string | null;
  /** Audience of a model (kids, mixed, gender code). */
  abstract audience(model: LedgerModelView): AudienceDecision;
  /**
   * Collection ids a model should be linked to (rules and categories), in
   * primary-collection order, without duplicates.
   */
  abstract wantedLinks(
    model: LedgerModelView,
    index: CollectionIndex,
  ): { ids: string[]; issues: PlanIssue[] };
}

/** The one planner of dry run and apply. Pure: no database, no clock. */
export abstract class ApplyPlanner {
  abstract plan(input: PlanInput): ModelPlan;
}

/** Batch read of shop state: at most four statements (five with images). */
export abstract class ApplyShopReader {
  abstract read(
    scope: WriteScope,
    models: ShopReadKey[],
    opts?: { images?: boolean },
  ): Promise<ShopState>;
}

/** Executes model plans. The only code that writes products and variants. */
export abstract class ApplyProductWriter {
  /**
   * One model, one transaction (through ApplyTxRunner): the shop rows, the
   * ledger columns of the model (product_id, applied*, locks, state,
   * last_apply_run_id / last_apply_action = the plan's action) and of its
   * variants (variant_id, sync_deactivated). Only called for a plan with
   * `write: true`. `shop` is the entry the plan was made from: every id the
   * plan names must be one of its ids (ApplyOwnershipError otherwise).
   * Throws ApplyRunLostError; every other failure is an `ok: false` result.
   */
  abstract execute(
    scope: WriteScope,
    plan: ModelPlan,
    shop: ShopProduct | null,
  ): Promise<ModelWriteResult>;
  /**
   * Records the outcome of models no transaction ran for (UNCHANGED, SKIP,
   * ERROR): `last_apply_run_id` and `last_apply_action` on the ledger rows,
   * one statement per action, own table only. A row this run already marked
   * (last_apply_run_id = the run) keeps its action unless the new one is
   * ERROR, so a resumed run does not turn CREATE into UNCHANGED.
   */
  abstract markOutcomes(
    scope: WriteScope,
    outcomes: { supplier_code: string; action: LastApplyAction }[],
  ): Promise<void>;
  /**
   * Renames value keys of one option of one product, in the option config
   * and in `options` of its variants. Takes the caller's transaction, so it
   * also runs inside `execute` for a plan's `option_renames`.
   */
  abstract renameOptionValues(
    tx: Prisma.TransactionClient,
    scope: WriteScope,
    productId: string,
    rename: OptionRename,
  ): Promise<{ variants: number }>;
}

/** Reads and writes the collections of the import. */
export abstract class ApplyCollectionWriter {
  /** Read only (a dry run calls it too). */
  abstract readState(scope: WriteScope): Promise<CollectionState>;
  /**
   * Executes a plan, parents first, COLLECTIONS_PER_TX per transaction
   * (through ApplyTxRunner): collections, their primary-locale name, the
   * ledger rows (creator_category_id, applied_hash). Writes nothing for an
   * item with action NONE. Throws ApplyRunLostError and
   * ApplyLockTimeoutError; a second call with the same state writes nothing.
   */
  abstract apply(
    scope: WriteScope,
    state: CollectionState,
    plan: CollectionPlan,
  ): Promise<CollectionApplyResult>;
}

// =============================================================================
// 10. Cursor, counts, preview and report blocks
// =============================================================================

/** SupplierSyncRun.cursor of an apply run. */
export type ApplyCursor =
  /** Stage A: the dry-run executor's own cursor, kept as it stores it. */
  | { stage: 'fetch'; fetch: RunCursor | null }
  | { stage: 'plan' }
  | { stage: 'collections' }
  | { stage: 'products'; batch_i: number; total: number }
  | { stage: 'finalize'; total: number }
  | { stage: 'report'; total: number };

/** SupplierSyncRun.progress, for the dashboard's bar. */
export interface ApplyProgress {
  stage: ApplyStage;
  done: number;
  total: number;
}

/** Counters over the plans of a run. Counts only. */
export interface PlanCounts {
  models: Record<ModelAction, number>;
  /** Skips by reason code. */
  skipped: Partial<Record<ApplyIssueCode, number>>;
  variants: {
    create: number;
    activate: number;
    deactivate: number;
    relink: number;
  };
  collections: { create: number; update: number };
  links: { add: number; remove: number };
  /** Field groups found locked, by group. */
  locks: Partial<Record<FieldGroup, number>>;
  /** Models that would be published (always 0 in phase 2). */
  publish: number;
}

/** What the guards of section 9.3 judge. Counts only. */
export interface GuardInput {
  counts: PlanCounts;
  /** Models of the connection that have a product, before the run. */
  imported_models: number;
  /** Active shop variants of those products, before the run. */
  imported_active_variants: number;
  /** Ledger models the run may write from. */
  ledger_models: number;
  /** Environment of the read the run writes from. */
  environment: string;
  /** Environments whose data may feed shop tables. */
  write_environments: string[];
  /** Model list of that read, and of the whole read before it (null: none). */
  listed: number | null;
  listed_before: number | null;
  /** The store's creator, primary locale and platform category were read. */
  store_readable: boolean;
  /** The app is still in effect for the store. */
  app_on: boolean;
  /** The read the run writes from is whole and its MISSING sweep is done. */
  ledger_qualified: boolean;
}

export interface GuardResult {
  code: ApplyGuardCode;
  /** True: an apply stops before its first shop write. */
  blocking: boolean;
  /** Numbers behind the verdict (counts and shares, never a price). */
  detail: Record<string, number | string | boolean | null>;
}

export interface PreviewSample {
  supplier_code: string;
  action: ModelAction;
  skip_reason?: ApplyIssueCode;
  before: ModelSnapshot | null;
  after: ModelSnapshot | null;
}

/** Block `apply_preview` of a dry run's report. */
export interface ApplyPreviewBlock {
  v: 1;
  options: ApplyOptions;
  text_lang: string;
  text_lang_is_primary: boolean;
  /** The read the preview was planned from. */
  ledger_run_id: string;
  counts: PlanCounts;
  /** Issues the plans raised, by code. */
  issues: Partial<Record<ApplyIssueCode, number>>;
  guards: GuardResult[];
  /** Any guard is blocking: the API refuses an apply on this preview. */
  blocking: boolean;
  samples: PreviewSample[];
}

export interface DurationStats {
  n: number;
  p50: number;
  p95: number;
  max: number;
}

/** Block `apply` of an apply run's report. */
export interface ApplyReportBlock {
  v: 1;
  options: ApplyOptions;
  text_lang: string;
  ledger_run_id: string;
  /** As executed: models by SupplierModel.last_apply_action of this run. */
  models: Record<LastApplyAction, number>;
  /** Summed over the executed plans of every attempt. */
  variants: PlanCounts['variants'];
  collections: { created: number; updated: number; adopted: number };
  links: { added: number; removed: number };
  locks: Partial<Record<FieldGroup, number>>;
  published: number;
  guards: GuardResult[];
  /** Model transactions, in ms. */
  tx_ms: DurationStats;
  lock_timeouts: number;
  /** Models written on their second try (R7). */
  retries: number;
  index: {
    rebuild_calls: number;
    rank_refreshes: number;
    store_rebuilds: number;
  };
  revalidations: number;
  /** Duration per stage, in ms. */
  stage_ms: Partial<Record<ApplyStage, number>>;
}
