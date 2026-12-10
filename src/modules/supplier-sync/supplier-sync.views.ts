import type {
  ConnectorCapabilities,
  FieldSpec,
} from './connectors/supplier-connector';
import type { SupplierConnector } from './connectors/supplier-connector';
import {
  DEFAULT_DETAIL_BATCH,
  DEFAULT_PAUSE_MS,
  DEFAULT_WRITE_PAUSE_MS,
  FETCH_MODES,
  MAX_WAREHOUSES,
  MAX_WRITE_PAUSE_MS,
  MIN_WRITE_PAUSE_MS,
  PRICE_BASES,
  PRICE_TIERS,
  resolveCallsPerDay,
  type ConnectionConfig,
  type FetchMode,
  type PriceBase,
  type PriceTier,
  type RunOptions,
} from './supplier-sync.constants';
import type { ShapesSource } from './connectors/supplier-connector';

// Answers of the owner routes (design 3.3). No view holds credentials_enc,
// the user name, the password or a token: the row types below do not even
// carry the encrypted column.

export interface ConnectorView {
  key: string;
  name_key: string;
  credential_fields: FieldSpec[];
  brands: string[];
  languages: string[];
  environments: string[];
  /** Environments whose data may be written to the shop. */
  write_environments: string[];
  warehouses: string[];
  price_bases: readonly PriceBase[];
  price_tiers: readonly PriceTier[];
  fetch_modes: readonly FetchMode[];
  max_detail_batch: number;
  defaults: ConnectionConfig;
  shapes_source: ShapesSource;
  catalog_version: string;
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
  /** Non-secret facts of the last successful verify; null before one. */
  verify_info: {
    environment: string | null;
    token_ttl_s: number | null;
  } | null;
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
  verify_info: true,
  // Phase 4: the admin hold (PHASE4-DESIGN 14.3); never a secret.
  hold_at: true,
  hold_note: true,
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
  verify_info?: unknown;
  /** Phase 4: set while the platform holds the connection. */
  hold_at?: Date | null;
  hold_note?: string | null;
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
    brands: [...caps.brands],
    languages: [...caps.languages],
    environments: [...caps.environments],
    write_environments: [...caps.writeEnvironments],
    warehouses: [...caps.warehouses],
    price_bases: PRICE_BASES,
    price_tiers: PRICE_TIERS,
    fetch_modes: FETCH_MODES,
    max_detail_batch: caps.detailBatchSize,
    defaults: resolveConfig({}, caps),
    shapes_source: caps.shapesSource,
    catalog_version: caps.catalogVersion,
  };
}

/** Longest id the setting `platform_category_id` may hold. */
export const PLATFORM_CATEGORY_ID_MAX = 64;

const oneOf = <T extends string>(
  value: unknown,
  list: readonly T[],
  fallback: T,
): T =>
  typeof value === 'string' && (list as readonly string[]).includes(value)
    ? (value as T)
    : fallback;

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
  const warehouses = Array.isArray(o.warehouses)
    ? [
        ...new Set(
          o.warehouses.filter(
            (w): w is string =>
              typeof w === 'string' && caps.warehouses.includes(w),
          ),
        ),
      ]
    : [];
  return {
    environment: oneOf(
      o.environment,
      caps.environments,
      caps.defaultEnvironment,
    ),
    // `catalog` is the name the setting had before the move to WSCLIENTS.
    brand: oneOf(o.brand ?? o.catalog, caps.brands, caps.defaultBrand),
    include_outlet: o.include_outlet === true,
    source_langs: langs.length ? langs.slice(0, 2) : [caps.defaultLanguage],
    warehouses: warehouses.length
      ? warehouses.slice(0, MAX_WAREHOUSES)
      : [...caps.defaultWarehouses],
    price_base: oneOf(o.price_base, PRICE_BASES, 'confidential'),
    price_tier: oneOf(o.price_tier, PRICE_TIERS, 'box'),
    fetch_mode: oneOf(o.fetch_mode, FETCH_MODES, 'batched'),
    pause_ms: typeof o.pause_ms === 'number' ? o.pause_ms : DEFAULT_PAUSE_MS,
    // Never above what the connector's details call takes.
    detail_batch:
      typeof o.detail_batch === 'number' && Number.isFinite(o.detail_batch)
        ? Math.min(
            caps.detailBatchSize,
            Math.max(1, Math.floor(o.detail_batch)),
          )
        : Math.min(caps.detailBatchSize, DEFAULT_DETAIL_BATCH),
    // Import writer (PHASE2-DESIGN 9.2): null until the owner chose one.
    platform_category_id:
      typeof o.platform_category_id === 'string' &&
      o.platform_category_id.length > 0 &&
      o.platform_category_id.length <= PLATFORM_CATEGORY_ID_MAX
        ? o.platform_category_id
        : null,
    write_pause_ms:
      typeof o.write_pause_ms === 'number' && Number.isFinite(o.write_pause_ms)
        ? Math.min(
            MAX_WRITE_PAUSE_MS,
            Math.max(MIN_WRITE_PAUSE_MS, Math.floor(o.write_pause_ms)),
          )
        : DEFAULT_WRITE_PAUSE_MS,
    ...laterPhaseKeys(o),
  };
}

/** Keys of the media settings (phase 5) a stored config carries over. */
const MEDIA_CONFIG_KEYS = [
  'media_mode',
  'media_permission',
  'media_gallery_cap',
  'media_pause_ms',
  'media_daily_mb',
  'media_quota_mb',
  'media_recheck_days',
] as const;

/**
 * Settings of phases 4, 5 and 8 (a) that have their own readers
 * (resolveCallsPerDay, resolveFailureMail, resolveMediaSettings,
 * resolveTextSettings). They are carried over only when stored, so a
 * connection saved without them resolves exactly as before, and a save of
 * the phase 1 settings never drops them. Wrong types are dropped here; the
 * readers bound the values.
 */
function laterPhaseKeys(o: Record<string, unknown>): Partial<ConnectionConfig> {
  const out: Partial<ConnectionConfig> = {};
  if (typeof o.calls_per_day === 'number' && Number.isFinite(o.calls_per_day)) {
    out.calls_per_day = resolveCallsPerDay(o);
  }
  if (typeof o.failure_mail === 'boolean') out.failure_mail = o.failure_mail;
  const isObj = (v: unknown) =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  for (const key of MEDIA_CONFIG_KEYS) {
    const v = o[key];
    if (key === 'media_mode') {
      if (typeof v === 'string') out.media_mode = v;
    } else if (key === 'media_permission') {
      if (isObj(v)) out.media_permission = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = v;
    }
  }
  if (isObj(o.translation)) out.translation = o.translation;
  return out;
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
    verify_info: toVerifyInfo(row.verify_info),
  };
}

function toVerifyInfo(raw: unknown): ConnectionView['verify_info'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  return {
    environment: typeof o.environment === 'string' ? o.environment : null,
    token_ttl_s:
      typeof o.token_ttl_s === 'number' && Number.isFinite(o.token_ttl_s)
        ? o.token_ttl_s
        : null,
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
    // A run stored before the move may say 'compare': both passes were read
    // then, so it is shown as a run that kept outlet items.
    outlet:
      o.outlet === 'exclude'
        ? 'exclude'
        : o.outlet === 'include' || o.outlet === 'compare'
          ? 'include'
          : config.include_outlet
            ? 'include'
            : 'exclude',
    langs: langs.length ? langs.slice(0, 2) : config.source_langs,
    model_limit:
      typeof o.model_limit === 'number' && o.model_limit > 0
        ? Math.floor(o.model_limit)
        : null,
    // `stock_sample` is the name the option had before the move.
    stock_check: (o.stock_check ?? o.stock_sample) !== false,
  };
}
