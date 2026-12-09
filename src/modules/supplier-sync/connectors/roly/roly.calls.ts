import type { CallSpec } from '../supplier-http';

/**
 * Calls of the Roly / Stamina connector on the supplier's official client
 * API "WSCLIENTS" (plans/namez-business/WSCLIENTS-CONNECTOR-DESIGN.md,
 * sections 1 and 5.2). Six READ calls and nothing else: no path under
 * /order, /doc or /stock/consignment exists here, and the client can only
 * send GET and POST. A spec asserts it, so an edit that adds one fails the
 * build.
 *
 * Paths are spelled as the supplier's Swagger spells them (`/api/v1/...`);
 * the manual writes the same calls as `/api/v1.0/...`. Which spelling the
 * server answers is settled by the probe: each path is one constant here.
 */

/** `host:port` of the API per environment. The token never goes elsewhere. */
export const ROLY_HOSTS = {
  production: 'clientsws.gorfactory.es:2096',
  development: 'devclientsws.gorfactory.es:2096',
} as const;

export type RolyEnvironment = keyof typeof ROLY_HOSTS;
export const ROLY_ENVIRONMENTS = Object.keys(ROLY_HOSTS) as RolyEnvironment[];

/**
 * Version of `item/getcatalog`. v2.4 is a strict superset of v2.3 (five more
 * fields, all optional in the shape table), but only Swagger names it: going
 * back to the last version of the manual is this one constant ('v2.3').
 */
export const CATALOG_VERSION: 'v2.4' | 'v2.3' = 'v2.4';

/** Separator of the ids in `modelList` (Swagger example: 6424;6502;0100). */
export const MODEL_LIST_SEPARATOR = ';';

const KB = 1024;
const MB = 1024 * KB;

export const ROLY_CALLS = {
  login: {
    key: 'POST login',
    method: 'POST',
    path: '/api/v1/login',
    maxBytes: 64 * KB,
    totalTimeoutMs: 20_000,
    headersTimeoutMs: 20_000,
    isToken: true,
  },
  models: {
    key: 'GET models',
    method: 'GET',
    path: '/api/v1/item/getmodelsidlist',
    query: ['brand'],
    maxBytes: 1 * MB,
    totalTimeoutMs: 60_000,
    headersTimeoutMs: 30_000,
  },
  catalog: {
    key: 'GET catalog',
    method: 'GET',
    path: `/api/${CATALOG_VERSION}/item/getcatalog`,
    query: ['lang', 'brand', 'modelList'],
    // The cap of the whole-brand stream; a batch answer is held to
    // CATALOG_BATCH_MAX_BYTES by the connector.
    maxBytes: 192 * MB,
    totalTimeoutMs: 600_000,
    headersTimeoutMs: 120_000,
  },
  tree: {
    key: 'GET tree',
    method: 'GET',
    path: '/api/v1/item/categories/tree',
    query: ['lang', 'brand'],
    maxBytes: 8 * MB,
    totalTimeoutMs: 60_000,
    headersTimeoutMs: 30_000,
  },
  pricelist: {
    key: 'POST pricelist',
    method: 'POST',
    path: '/api/v1/item/pricelist',
    maxBytes: 96 * MB,
    totalTimeoutMs: 300_000,
    headersTimeoutMs: 120_000,
  },
  stock: {
    key: 'POST stock',
    method: 'POST',
    path: '/api/v1/stock/getuserstock',
    maxBytes: 64 * MB,
    totalTimeoutMs: 180_000,
    headersTimeoutMs: 120_000,
  },
} as const satisfies Record<string, CallSpec>;

/** Cap and time of one catalogue batch (the call's own cap is the stream's). */
export const CATALOG_BATCH_MAX_BYTES = 32 * MB;
export const CATALOG_BATCH_TIMEOUT_MS = 90_000;

/** Brands a tree call takes (the manual does not list roly_stamina there). */
export const ROLY_TREE_BRANDS = ['roly', 'stamina'] as const;

export const ROLY_BRANDS = ['roly', 'stamina', 'roly_stamina'];

/** Warehouse codes of the stock call (manual 7.1). */
export const ROLY_WAREHOUSES = ['2010', '2020', '2030', '2040'];
