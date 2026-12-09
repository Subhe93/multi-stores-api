/*
 * Shared helpers of the supplier specs: a connector context on the fake
 * supplier, a CryptoService with a test key, and a recursive scan for
 * secrets in any answer.
 */
import { randomBytes } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { httpPolicyOf } from '../connectors/connector-registry';
import { RolyConnector } from '../connectors/roly/roly.connector';
import { SupplierBudget } from '../connectors/supplier-budget';
import type {
  ConnectorContext,
  ConnectorIssue,
  ShapeObservation,
  SupplierCredentials,
} from '../connectors/supplier-connector';
import { SupplierHttp } from '../connectors/supplier-http';
import {
  FAKE_PASSWORD,
  FAKE_TOKEN_MARK,
  FAKE_USER,
  type FakeRoly,
} from './fake-roly-server.mockspec';

/** A CryptoService on a random key of this test process (never a real one). */
export function testCrypto(): CryptoService {
  const key = randomBytes(32).toString('base64');
  const config = {
    get: (name: string) => (name === 'ENCRYPTION_KEY' ? key : undefined),
  } as unknown as ConfigService;
  return new CryptoService(config);
}

export const fakeCreds = (): SupplierCredentials => ({
  username: FAKE_USER,
  password: FAKE_PASSWORD,
});

export interface TestContext {
  connector: RolyConnector;
  http: SupplierHttp;
  budget: SupplierBudget;
  ctx: ConnectorContext;
  issues: ConnectorIssue[];
  observations: ShapeObservation[];
  /** Waits the budget asked for (it never really sleeps in specs). */
  waits: number[];
  abort: AbortController;
}

/** A connector context whose HTTP goes to the fake supplier, without pauses. */
export function buildTestContext(
  fake: FakeRoly,
  opts: {
    brand?: string;
    environment?: string;
    creds?: SupplierCredentials;
    maxCalls?: number;
    /** Clock of the connector's token expiry hint. */
    now?: () => number;
  } = {},
): TestContext {
  const connector = new RolyConnector({ now: opts.now });
  const environment = opts.environment ?? 'development';
  const http = new SupplierHttp(httpPolicyOf(connector, environment), {
    transport: fake.transport,
    lookup: fake.lookup,
    allowPrivate: true,
  });
  const waits: number[] = [];
  const abort = new AbortController();
  const budget = new SupplierBudget({
    signal: abort.signal,
    maxCalls: opts.maxCalls,
    // A frozen clock: the pause asked for is always the full pause.
    now: () => 0,
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  const issues: ConnectorIssue[] = [];
  const observations: ShapeObservation[] = [];
  const ctx: ConnectorContext = {
    http,
    budget,
    token: connector.createTokenSource(
      opts.creds ?? fakeCreds(),
      http,
      budget,
      environment,
      abort.signal,
    ),
    environment,
    brand: opts.brand ?? 'roly_stamina',
    signal: abort.signal,
    issue: (i) => issues.push(i),
    observe: (o) => observations.push(o),
  };
  return { connector, http, budget, ctx, issues, observations, waits, abort };
}

/** Every string inside a value (keys and values), for secret scans. */
export function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) allStrings(v, out);
  else if (value instanceof Date) out.push(value.toISOString());
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      allStrings(v, out);
    }
  }
  return out;
}

/**
 * Fails when an answer holds a credential, a token, the encrypted column or
 * anything that looks like one.
 */
export function expectNoSecrets(
  value: unknown,
  secrets: string[] = [FAKE_USER, FAKE_PASSWORD],
): void {
  const text = allStrings(value).join('\n');
  for (const secret of secrets) {
    expect(text.includes(secret)).toBe(false);
    expect(text.includes(encodeURIComponent(secret))).toBe(false);
    expect(text.includes(Buffer.from(secret).toString('base64'))).toBe(false);
  }
  expect(text).not.toMatch(/credentials_enc/);
  expect(text.includes(FAKE_TOKEN_MARK)).toBe(false);
  // Anything shaped like a JWT.
  expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\./);
  expect(text).not.toMatch(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/);
  expect(text).not.toMatch(/access_token/);
  expect(text).not.toMatch(/\bv[12]:[A-Za-z0-9+/=]{16,}/);
}
