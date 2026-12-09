import { Injectable } from '@nestjs/common';
import { RolyConnector } from './roly/roly.connector';
import type { SupplierConnector } from './supplier-connector';
import { SupplierError } from './supplier-errors';
import { SupplierHttp, type SupplierHttpPolicy } from './supplier-http';

/**
 * The connectors of the supplier_sync app. A second supplier is one class
 * and one entry here; the runner, the services and the screens do not
 * change. Pure lookup: no work at load.
 */
const CONNECTORS: Record<string, SupplierConnector> = {
  roly: new RolyConnector(),
};

export const SUPPLIER_CONNECTOR_KEYS = Object.keys(CONNECTORS);

/**
 * The HTTP policy of a connector in ONE environment: the single host of that
 * environment and the connector's call list. A client built from it cannot
 * reach the other environment, so a token obtained on the test system can
 * never be sent to the real one, nor the reverse.
 */
export function httpPolicyOf(
  connector: SupplierConnector,
  environment: string,
): SupplierHttpPolicy {
  const hosts = connector.capabilities().hostByEnvironment;
  if (!Object.hasOwn(hosts, environment)) {
    throw new SupplierError(
      'SUPPLIER_HOST_NOT_ALLOWED',
      'unknown supplier environment',
    );
  }
  return { allowedHosts: [hosts[environment]], calls: connector.calls() };
}

/** Builds the HTTP client of a connector (replaced in specs). */
export type SupplierHttpFactory = (
  connector: SupplierConnector,
  environment: string,
) => SupplierHttp;
export const SUPPLIER_HTTP_FACTORY = Symbol('SUPPLIER_HTTP_FACTORY');

export const defaultSupplierHttpFactory: SupplierHttpFactory = (
  connector,
  environment,
) => new SupplierHttp(httpPolicyOf(connector, environment));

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
