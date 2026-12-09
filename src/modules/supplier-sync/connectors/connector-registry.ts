import { Injectable } from '@nestjs/common';
import { RolyConnector } from './roly/roly.connector';
import type { SupplierConnector } from './supplier-connector';
import {
  SupplierHttp,
  type SupplierHttpDeps,
  type SupplierHttpPolicy,
} from './supplier-http';

/**
 * The connectors of the supplier_sync app. A second supplier is one class
 * and one entry here; the runner, the services and the screens do not
 * change. Pure lookup: no work at load.
 */
const CONNECTORS: Record<string, SupplierConnector> = {
  roly: new RolyConnector(),
};

export const SUPPLIER_CONNECTOR_KEYS = Object.keys(CONNECTORS);

/** The HTTP policy of a connector: its API hosts and its call list. */
export function httpPolicyOf(connector: SupplierConnector): SupplierHttpPolicy {
  return {
    allowedHosts: connector.capabilities().allowedHosts,
    calls: connector.calls(),
  };
}

/** Builds the HTTP client of a connector (replaced in specs). */
export type SupplierHttpFactory = (
  connector: SupplierConnector,
) => SupplierHttp;
export const SUPPLIER_HTTP_FACTORY = Symbol('SUPPLIER_HTTP_FACTORY');

export const defaultSupplierHttpFactory: SupplierHttpFactory = (connector) =>
  new SupplierHttp(httpPolicyOf(connector));

/** Spec helper: a factory with an injected transport / lookup. */
export function supplierHttpFactoryWith(
  deps: SupplierHttpDeps,
): SupplierHttpFactory {
  return (connector) => new SupplierHttp(httpPolicyOf(connector), deps);
}

@Injectable()
export class ConnectorRegistry {
  keys(): string[] {
    return [...SUPPLIER_CONNECTOR_KEYS];
  }

  all(): SupplierConnector[] {
    return Object.values(CONNECTORS);
  }

  find(key: string): SupplierConnector | null {
    return Object.prototype.hasOwnProperty.call(CONNECTORS, key)
      ? CONNECTORS[key]
      : null;
  }
}
