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
  /** One login call, no retry. Never throws for a supplier-side failure. */
  verify(creds: SupplierCredentials, http: SupplierHttp): Promise<VerifyResult>;
  /** Token holder of one run: memory only, renewed on demand. */
  createTokenSource(
    creds: SupplierCredentials,
    http: SupplierHttp,
    budget: SupplierBudget,
    signal?: AbortSignal,
  ): TokenSource;
  listModels(ctx: ConnectorContext): Promise<ModelStub[]>;
  fetchModels(
    ctx: ConnectorContext,
    codes: string[],
    lang: string,
    opts: { includeOutlet: boolean },
  ): Promise<ModelBatch>;
  fetchCategories(
    ctx: ConnectorContext,
    lang: string,
  ): Promise<NormalizedCategory[]>;
  fetchStock(
    ctx: ConnectorContext,
    skus: string[],
  ): Promise<Map<string, number | null>>;
}

export interface ConnectorCapabilities {
  languages: string[];
  defaultLanguage: string;
  priceCurrency: string;
  catalogs: string[];
  defaultCatalog: string;
  hasChangedSince: boolean;
  detailBatchSize: number;
  stockBatchSize: number;
  /** API hosts (the only hosts that receive the token). */
  allowedHosts: string[];
  /** Image hosts (never receive the token). */
  mediaHostSuffixes: string[];
  /**
   * 'synthetic' while the payload shapes come from the plugin's field names
   * only; 'probe' once the real probe output confirmed them. Shown in every
   * report.
   */
  shapesSource: 'synthetic' | 'probe';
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
  tokenTtlSeconds?: number | null;
  tokenType?: string | null;
}

export interface TokenSource {
  /** The current token; obtains one on first use. */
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
    };

export interface ConnectorContext {
  /** Bound to the connector's host and call allow-list. */
  http: SupplierHttp;
  /** The run's call budget: every call goes through it. */
  budget: SupplierBudget;
  /** Lazily obtains / renews the token; memory only. */
  token: TokenSource;
  catalog: string;
  /** Cancel / shutdown. */
  signal: AbortSignal;
  /** Row-level findings. */
  issue(i: ConnectorIssue): void;
  /** Shape facts for the report (unknown fields, mismatches). */
  observe(o: ShapeObservation): void;
}

export interface ModelStub {
  code: string;
  lastModified: string | null;
}

/** Text of one model in one language. `*_src` is the text as sent. */
export interface ModelText {
  title: string | null;
  title_src: string | null;
  description: string | null;
  composition: string | null;
  observations: string | null;
}

export interface NormalizedModel {
  code: string;
  /** 'roly' | 'stamina' | null when the payload does not say. */
  origin: string | null;
  gender: string | null;
  gender_src: string | null;
  family: string | null;
  family_src: string | null;
  /** LASTMODIFIED as sent (its meaning is unconfirmed). */
  last_modified: string | null;
  text: ModelText;
  images: string[];
  measure_images: string[];
  /** Image entries dropped (not https or a foreign host). */
  images_dropped: number;
  /** Unknown scalar fields, bounded. Not part of the hash. */
  extra: Record<string, unknown>;
}

export interface VariantText {
  title: string | null;
  title_src: string | null;
  color: string | null;
  color_src: string | null;
  size: string | null;
}

export type PriceState = 'ok' | 'zero' | 'unparsed' | 'empty';

export interface NormalizedVariant {
  sku: string;
  model_code: string;
  color_code: string | null;
  size_code: string | null;
  ean: string | null;
  /** Decimal string with at most four places; null when not usable. */
  price: string | null;
  price_state: PriceState;
  text: VariantText;
  color_hex: string | null;
  color_hex2: string | null;
  image: string | null;
  image_dropped: boolean;
  weight: string | null;
  box: string | null;
  shop_original: string | null;
  extra: Record<string, unknown>;
}

export interface NormalizedCategory {
  id: string;
  parent_id: string | null;
  name: string | null;
  name_src: string | null;
}

export interface ModelBatch {
  models: NormalizedModel[];
  variants: NormalizedVariant[];
  categoryLinks: { modelCode: string; categoryId: string }[];
  /** Asked codes the answer did not hold. */
  notReturned: string[];
}
