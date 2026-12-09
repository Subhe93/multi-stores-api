import type {
  ConnectorCapabilities,
  FieldSpec,
} from './connectors/supplier-connector';
import type { SupplierConnector } from './connectors/supplier-connector';
import {
  DEFAULT_DETAIL_BATCH,
  DEFAULT_PAUSE_MS,
  type ConnectionConfig,
  type RunOptions,
} from './supplier-sync.constants';

// Answers of the owner routes (design 3.3). No view holds credentials_enc,
// the user name, the password or a token: the row types below do not even
// carry the encrypted column.

export interface ConnectorView {
  key: string;
  name_key: string;
  credential_fields: FieldSpec[];
  catalogs: string[];
  languages: string[];
  shapes_source: 'synthetic' | 'probe';
}

export interface ConnectionView {
  connector_key: string;
  status: string;
  credentials_saved: boolean;
  username_hint: string | null;
  credentials_set_at: Date | null;
  last_verified_at: Date | null;
  last_check_at: Date | null;
  last_error_code: string | null;
  config: ConnectionConfig;
}

export interface RunView {
  id: string;
  kind: string;
  mode: string;
  status: string;
  options: unknown;
  progress: unknown;
  stats: unknown;
  issue_count: number;
  error: string | null;
  attempt: number;
  heartbeat_at: Date | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  /** The owner asked to stop a run that has not ended yet. */
  cancel_requested: boolean;
  has_report: boolean;
}

export interface IssueView {
  id: string;
  level: string;
  code: string;
  supplier_ref: string | null;
  message: string;
  created_at: Date;
}

/** Columns of SupplierConnection a view is built from (never the secret). */
export const CONNECTION_VIEW_SELECT = {
  id: true,
  store_id: true,
  connector_key: true,
  status: true,
  credentials_hint: true,
  credentials_set_at: true,
  last_verified_at: true,
  last_check_at: true,
  last_error_code: true,
  config: true,
} as const;

export interface ConnectionRow {
  id: string;
  store_id: string;
  connector_key: string;
  status: string;
  credentials_hint: string | null;
  credentials_set_at: Date | null;
  last_verified_at: Date | null;
  last_check_at: Date | null;
  last_error_code: string | null;
  config: unknown;
}

/** Columns of SupplierSyncRun a RunView is built from (no report body). */
export const RUN_VIEW_SELECT = {
  id: true,
  kind: true,
  mode: true,
  status: true,
  options: true,
  progress: true,
  stats: true,
  issue_count: true,
  error: true,
  attempt: true,
  heartbeat_at: true,
  created_at: true,
  started_at: true,
  finished_at: true,
  cancel_requested_at: true,
  report_bytes: true,
} as const;

export interface RunRow {
  id: string;
  kind: string;
  mode: string;
  status: string;
  options: unknown;
  progress: unknown;
  stats: unknown;
  issue_count: number;
  error: string | null;
  attempt: number;
  heartbeat_at: Date | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  cancel_requested_at?: Date | null;
  report_bytes: number | null;
}

export function toConnectorView(connector: SupplierConnector): ConnectorView {
  const caps = connector.capabilities();
  return {
    key: connector.key,
    name_key: connector.nameKey,
    credential_fields: connector.credentialFields(),
    catalogs: [...caps.catalogs],
    languages: [...caps.languages],
    shapes_source: caps.shapesSource,
  };
}

/** The stored config with every default filled in. */
export function resolveConfig(
  raw: unknown,
  caps: ConnectorCapabilities,
): ConnectionConfig {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<
    string,
    unknown
  >;
  const langs = Array.isArray(o.source_langs)
    ? o.source_langs.filter(
        (l): l is string => typeof l === 'string' && caps.languages.includes(l),
      )
    : [];
  return {
    catalog:
      typeof o.catalog === 'string' && caps.catalogs.includes(o.catalog)
        ? o.catalog
        : caps.defaultCatalog,
    include_outlet: o.include_outlet === true,
    source_langs: langs.length ? langs.slice(0, 2) : [caps.defaultLanguage],
    pause_ms: typeof o.pause_ms === 'number' ? o.pause_ms : DEFAULT_PAUSE_MS,
    // Never above what the connector's details call takes.
    detail_batch:
      typeof o.detail_batch === 'number' && Number.isFinite(o.detail_batch)
        ? Math.min(
            caps.detailBatchSize,
            Math.max(1, Math.floor(o.detail_batch)),
          )
        : Math.min(caps.detailBatchSize, DEFAULT_DETAIL_BATCH),
  };
}

export function toConnectionView(
  row: ConnectionRow,
  caps: ConnectorCapabilities,
): ConnectionView {
  return {
    connector_key: row.connector_key,
    status: row.status,
    credentials_saved: row.credentials_set_at !== null,
    username_hint: row.credentials_hint,
    credentials_set_at: row.credentials_set_at,
    last_verified_at: row.last_verified_at,
    last_check_at: row.last_check_at,
    last_error_code: row.last_error_code,
    config: resolveConfig(row.config, caps),
  };
}

export function toRunView(row: RunRow): RunView {
  return {
    id: row.id,
    kind: row.kind,
    mode: row.mode,
    status: row.status,
    options: row.options,
    progress: row.progress,
    stats: row.stats,
    issue_count: row.issue_count,
    error: row.error,
    attempt: row.attempt,
    heartbeat_at: row.heartbeat_at,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
    cancel_requested: (row.cancel_requested_at ?? null) !== null,
    has_report: row.report_bytes !== null,
  };
}

/** The stored run options with every default filled in. */
export function resolveRunOptions(
  raw: unknown,
  config: ConnectionConfig,
): RunOptions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<
    string,
    unknown
  >;
  const langs = Array.isArray(o.langs)
    ? o.langs.filter((l): l is string => typeof l === 'string')
    : [];
  return {
    outlet:
      o.outlet === 'exclude' || o.outlet === 'include' || o.outlet === 'compare'
        ? o.outlet
        : 'compare',
    langs: langs.length ? langs.slice(0, 2) : config.source_langs,
    model_limit:
      typeof o.model_limit === 'number' && o.model_limit > 0
        ? Math.floor(o.model_limit)
        : null,
    stock_sample: o.stock_sample !== false,
  };
}
