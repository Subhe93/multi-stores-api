import type { IssueLevel } from '../supplier-sync.constants';
import type { SupplierBudget } from './supplier-budget';
import type {
  IssueCode,
  ShapeMismatch,
  SupplierErrorCode,
} from './supplier-errors';
import type { CallSpec, SupplierHttp } from './supplier-http';

/**
 * Connector contract of the supplier_sync app (plan 3.3, design 2.1). A
 * connector returns normalized data and never touches the database. All its
 * HTTP goes through SupplierHttp (host and call allow-list, TLS checks on,
 * timeouts, size caps) and, inside a run, through the run's SupplierBudget.
 */
export interface SupplierConnector {
  /** Registry key, e.g. 'roly'. */
  key: string;
  /** i18n key of the supplier's name (dashboard). */
  nameKey: string;
  capabilities(): ConnectorCapabilities;
  /** What the dashboard form asks for. */
  credentialFields(): FieldSpec[];
  /** Every call this connector may make (the client's call allow-list). */
  calls(): CallSpec[];
  /**
   * One login call, no retry. Never throws for a supplier-side failure.
   * `http` is bound to the host of `environment`.
   */
  verify(
    creds: SupplierCredentials,
    http: SupplierHttp,
    environment: string,
  ): Promise<VerifyResult>;
  /** Token holder of one run: memory only, renewed on demand. */
  createTokenSource(
    creds: SupplierCredentials,
    http: SupplierHttp,
    budget: SupplierBudget,
    environment: string,
    signal?: AbortSignal,
  ): TokenSource;
  /** The ids of every model of the connection's brand. */
  listModels(ctx: ConnectorContext): Promise<ModelStub[]>;
  /** One catalogue call for some model ids in one language. */
  fetchModels(
    ctx: ConnectorContext,
    ids: string[],
    lang: string,
  ): Promise<ModelBatch>;
  /**
   * The whole catalogue of the brand in one streamed call. Models are handed
   * over one at a time as their rows end; the rows of a model must be
   * adjacent. Nothing is retried once a model was handed over.
   */
  streamModels(
    ctx: ConnectorContext,
    lang: string,
    onModel: (model: StreamedModel) => Promise<void>,
  ): Promise<{ models: number }>;
  /** The category tree(s) of the connection's brand in one language. */
  fetchCategories(
    ctx: ConnectorContext,
    lang: string,
  ): Promise<NormalizedCategory[]>;
  /** The price list of the brand, streamed row by row (values are private). */
  fetchPrices(
    ctx: ConnectorContext,
    opts: { includeOutlet: boolean },
    onRow: (row: NormalizedPrice) => void,
  ): Promise<{ rows: number }>;
  /** The whole stock of one warehouse, streamed row by row. */
  fetchStock(
    ctx: ConnectorContext,
    warehouse: string,
    onRow: (row: NormalizedStock) => void,
  ): Promise<{ rows: number }>;
}

export type ShapesSource = 'documented' | 'probe';

export const STOCK_ABSENT_MEANINGS = ['unknown', 'zero'] as const;
export type StockAbsentMeans = (typeof STOCK_ABSENT_MEANINGS)[number];

export interface ConnectorCapabilities {
  languages: string[];
  defaultLanguage: string;
  /** The currency a price row is expected to carry. */
  priceCurrency: string;
  brands: string[];
  defaultBrand: string;
  /** Environments of the supplier's API, e.g. production and development. */
  environments: string[];
  defaultEnvironment: string;
  /** Environments whose data may feed shop tables (never a test system). */
  writeEnvironments: string[];
  /** `host:port` of the API per environment (the only hosts that get the token). */
  hostByEnvironment: Record<string, string>;
  /** Warehouse codes of the stock call. */
  warehouses: string[];
  defaultWarehouses: string[];
  /** Stock is read per warehouse, not per sku. */
  stockMode: 'warehouse';
  /**
   * What it means when a variant has no row in any chosen stock answer
   * (PHASE4-DESIGN 3.2). 'unknown': absence says nothing, the stored number
   * is kept and turns unknown after the stale limit (also right when the
   * supplier lists zero rows). 'zero': absent means none on hand.
   */
  stockAbsentMeans: StockAbsentMeans;
  hasPriceList: boolean;
  hasChangedSince: boolean;
  detailBatchSize: number;
  /** Image hosts (never receive the token). */
  mediaHostSuffixes: string[];
  /**
   * The exact hosts the media fetcher may download from (PHASE5-DESIGN
   * 5.1). Stricter than `mediaHostSuffixes`, which only decides what the
   * ledger keeps. Never an API host.
   */
  mediaHosts: string[];
  /**
   * 'probe' once real catalogue answers showed `mediaHosts` to be the media
   * hosts; while 'documented', only a bounded allowlist may run a media
   * run (SUPPLIER_MEDIA_HOSTS_UNVERIFIED).
   */
  mediaHostsSource: ShapesSource;
  /**
   * 'documented' while the payload shapes come from the supplier's manual
   * and Swagger only; 'probe' once real answers confirmed them. Shown in
   * every report.
   */
  shapesSource: ShapesSource;
  /** Version label of the catalogue call, for the report. */
  catalogVersion: string;
}

export interface FieldSpec {
  name: string;
  labelKey: string;
  secret: boolean;
  maxLength: number;
}

export interface SupplierCredentials {
  username: string;
  password: string;
}

export interface VerifyResult {
  ok: boolean;
  code?: SupplierErrorCode;
  /** Seconds until the token's own expiry claim; null when it has none. */
  tokenTtlSeconds?: number | null;
}

export interface TokenSource {
  /** The current token; obtains one on first use and before it expires. */
  get(): Promise<string>;
  /** Drops the current token and obtains a new one (one login call). */
  renew(): Promise<string>;
}

export interface ConnectorIssue {
  level: IssueLevel;
  code: IssueCode;
  /** Supplier code / sku / category id the issue is about. */
  ref?: string | null;
  /** Safe text: field names and types, never a payload value. */
  message: string;
}

export type ShapeGroup =
  | 'list'
  | 'models'
  | 'variants'
  | 'categories'
  | 'prices'
  | 'stock';

export type ShapeObservation =
  // One (level, field) pair of one answer.
  | {
      kind: 'field';
      level: string;
      field: string;
      /** In the connector's shape table. */
      known: boolean;
      count: number;
      types: string[];
    }
  // One level of one answer: rows read and the optional fields expected.
  | { kind: 'level'; level: string; rows: number; expected: string[] }
  // A row (or an optional field of it) that did not fit the table.
  | {
      kind: 'row_mismatch';
      group: ShapeGroup;
      /** The row was skipped (a required field was missing or mistyped). */
      skipped: boolean;
      mismatch: ShapeMismatch;
    }
  // A measured fact about the answers that the documentation leaves open
  // (envelope of a call, spelling of a field, list separator, flag word).
  // `value` is a short label, never free text of the payload.
  | {
      kind: 'fact';
      topic: ShapeFactTopic;
      key: string;
      value: string;
      /** Times it was seen (default 1). */
      count?: number;
    };

export type ShapeFactTopic =
  | 'envelopes'
  | 'field_case'
  | 'list_separators'
  | 'flag_vocab'
  | 'field_varies';

export interface ConnectorContext {
  /** Bound to the host of the connection's environment and the call list. */
  http: SupplierHttp;
  /** The run's call budget: every call goes through it. */
  budget: SupplierBudget;
  /** Lazily obtains / renews the token; memory only. */
  token: TokenSource;
  environment: string;
  brand: string;
  /** Cancel / shutdown. */
  signal: AbortSignal;
  /** Row-level findings. */
  issue(i: ConnectorIssue): void;
  /** Shape facts for the report (unknown fields, mismatches). */
  observe(o: ShapeObservation): void;
}

/** A model id as the supplier's id list and `modelList` use it. */
export interface ModelStub {
  id: string;
}

/** Text of one model in one language. `*_src` is the text as sent. */
export interface ModelText {
  title: string | null;
  title_src: string | null;
  description: string | null;
  composition: string | null;
  /** "Comments on the product": never published as it is (see the design). */
  observations: string | null;
  /** Names of the family and the gender (the codes are the keys). */
  family: string | null;
  gender: string | null;
}

export interface ImagesByKind {
  model: string[];
  child: string[];
  details: string[];
  views: string[];
  other: string[];
}

export interface NormalizedModel {
  /** Model code with its family code, e.g. 'CA6424' (the ledger key). */
  code: string;
  /** Model id without the family code, e.g. '6424'. */
  model_id: string | null;
  /** 'roly' | 'stamina' | null, from the row's original brand. */
  origin: string | null;
  brand: string | null;
  /** Gender CODE (the name is in `text`). */
  gender: string | null;
  /** Family CODE: a product family, not a group of sibling models. */
  family: string | null;
  /** Link between versions of one design; no documented field gives it. */
  sibling_key: null;
  text: ModelText;
  /** Flat gallery: model, views, details, other, child. */
  images: string[];
  images_by_kind: ImagesByKind;
  measure_images: string[];
  /** `measures` as bounded text when it holds no media address. */
  measures: string | null;
  /** Image entries dropped (not https or a foreign host). */
  images_dropped: number;
  category_ids: string[];
  collections: string | null;
  /** Null when the rows of the model disagree. */
  is_for_children: boolean | null;
  children_mixed: boolean;
  is_novelty: boolean | null;
  /** Every variant is an outlet item / is out of the catalogue. */
  outlet: boolean | null;
  uncatalog: boolean | null;
  taric: string | null;
  made_in: string | null;
}

export interface VariantText {
  title: string | null;
  title_src: string | null;
  color: string | null;
  color_src: string | null;
  size: string | null;
}

export type PriceState = 'ok' | 'zero' | 'unparsed' | 'empty' | 'currency';

export interface NormalizedVariant {
  sku: string;
  model_code: string;
  color_code: string | null;
  size_code: string | null;
  ean: string | null;
  ean_pack: string | null;
  ean_box: string | null;
  text: VariantText;
  color_hex: string | null;
  color_hex2: string | null;
  color_hexes: string[];
  /** Swatch picture on a supplier media host (never sent to a browser). */
  color_swatch_url: string | null;
  image: string | null;
  image_dropped: boolean;
  moq: number | null;
  step_qty: number | null;
  pack_units: number | null;
  box_units: number | null;
  /** Weight of one piece as a decimal string with a point ('0.0625'). */
  weight: string | null;
  /** Unit of `weight` ('kg'). */
  weight_unit: string | null;
  /**
   * Gross weight of a full box as sent ('12.50 kg'); null when the row
   * carries no separate piece weight (the documented reading).
   */
  box_weight: string | null;
  box_size: string | null;
  volume: string | null;
  width: string | null;
  height: string | null;
  length: string | null;
  /** Price increments in percent (private, like every price figure). */
  pack_incr: string | null;
  units_incr: string | null;
  gender_code: string | null;
  is_for_children: boolean | null;
  outlet: boolean | null;
  uncatalog: boolean | null;
  extra: Record<string, unknown>;
}

/** One price per tier, as decimal strings with at most four places. */
export interface PriceTiers {
  box: string | null;
  pack: string | null;
  unit: string | null;
  /** Range prices 1..4 (empty when the list is not a range list). */
  ranges: (string | null)[];
}

/**
 * One row of the price list. Every amount is cost data of the store owner's
 * account: it goes to the private ledger columns only, never to a public
 * answer, an issue or a log line.
 */
export interface NormalizedPrice {
  sku: string;
  /**
   * Three capital letters, else null. A row without any currency (the
   * probe saw null on every row) carries the connector's expected currency
   * and `currency_assumed`.
   */
  currency: string | null;
  /** The row named no currency; `currency` is the assumed one. */
  currency_assumed: boolean;
  /** 'range' when any range price is present, else 'fixed'. */
  kind: 'fixed' | 'range';
  customer: PriceTiers;
  conf: PriceTiers;
  /** Upper limits of the ranges 1..3. */
  limits: (number | null)[];
  /** Every present retail price is twice its confidential price; null: none to check. */
  pvp_checked: boolean | null;
  /** A price field was present but could not be read as a number. */
  unparsed: boolean;
  outlet: boolean | null;
  type: string | null;
  shop: string | null;
  pack_incr: string | null;
  units_incr: string | null;
}

export interface NormalizedStock {
  sku: string;
  onhand: number | null;
  /** Date of the next arrival, 'YYYY-MM-DD', else null. */
  incoming: string | null;
  /** Quantity arriving on that date. */
  incoming_qty: number | null;
  state: string | null;
  brand: string | null;
}

export interface NormalizedCategory {
  id: string;
  parent_id: string | null;
  name: string | null;
  name_src: string | null;
  /** Brand of the tree the category came from. */
  brand: string | null;
  /** Position among its siblings as the supplier orders them. */
  sort_order: number | null;
}

export interface StreamedModel {
  model: NormalizedModel;
  variants: NormalizedVariant[];
}

export interface ModelBatch {
  models: NormalizedModel[];
  variants: NormalizedVariant[];
  /** Asked ids the answer held no row for. */
  notReturned: string[];
}
