/**
 * Shared harness of the A/B experiment specs: the real services over the
 * in-memory Prisma double, with a settable clock.
 *
 * A spec that uses the storefront payload must mock the storefront service
 * module (its product slug lookup) before importing this file:
 *   jest.mock('../storefront/storefront.service', () => ({
 *     resolveProductTargetBySlug: jest.fn(),
 *   }));
 */
import { abVariant, type AbVariant } from '@multi-stores/core/ab-testing';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RevalidationService } from '../../common/revalidation/revalidation.service';
import type { SecurityAuditService } from '../security/security-audit.service';
import type { StoreAppsService } from '../store-apps/store-apps.service';
import * as storefrontService from '../storefront/storefront.service';
import { AbAttributionService } from './ab-attribution.service';
import { AbBeaconService } from './ab-beacon.service';
import { AbExperimentCache } from './ab-experiment-cache';
import { AbExperimentsService } from './ab-experiments.service';
import { AbResultsService } from './ab-results.service';
import type { AbActor } from './ab-testing.types';
import {
  FakePrisma,
  IDS,
  fakeResolveProductTargetBySlug,
  fakeStoreApps,
  seedWorld,
} from './ab-fake-db.mockspec';

export const NOW = new Date('2026-12-06T10:00:00.000Z');
export const DAY_MS = 24 * 60 * 60 * 1000;

export const ADMIN: AbActor = {
  id: IDS.admin,
  email: 'admin@platform.test',
  role: 'ADMIN',
};
export const OWNER_A: AbActor = {
  id: IDS.ownerA,
  email: 'owner-a@store.test',
  role: 'CREATOR',
};

export const META = { ip: '203.0.113.7', userAgent: 'Mozilla/5.0 Chrome/130' };

export const CSS = '[data-section-key="product-buy"]{--store-primary:#E11D48}';

export function buildAb() {
  const db = seedWorld();
  const prisma = new FakePrisma(db);
  const apps = fakeStoreApps(prisma);
  const revalidation = {
    revalidateStoreById: jest.fn((_storeId: string) => Promise.resolve()),
  };
  const audit = {
    record: jest.fn((_input: Record<string, unknown>) => Promise.resolve()),
  };
  const cache = new AbExperimentCache();
  const clock = { now: new Date(NOW) };

  const resolver = storefrontService.resolveProductTargetBySlug as unknown;
  if (jest.isMockFunction(resolver)) {
    resolver.mockImplementation(
      (
        _prisma: unknown,
        store: { creator_id: string; store_type: string },
        slug: string,
      ) => fakeResolveProductTargetBySlug(prisma, store, slug),
    );
  }

  class Experiments extends AbExperimentsService {
    protected now(): Date {
      return new Date(clock.now);
    }
  }
  class Beacon extends AbBeaconService {
    protected now(): Date {
      return new Date(clock.now);
    }
  }
  class Attribution extends AbAttributionService {
    protected now(): Date {
      return new Date(clock.now);
    }
  }

  const experiments: AbExperimentsService = new Experiments(
    prisma as unknown as PrismaService,
    apps as unknown as StoreAppsService,
    revalidation as unknown as RevalidationService,
    audit as unknown as SecurityAuditService,
    cache,
  );
  const beacon: AbBeaconService = new Beacon(
    prisma as unknown as PrismaService,
    apps as unknown as StoreAppsService,
    cache,
  );
  const attribution: AbAttributionService = new Attribution(
    prisma as unknown as PrismaService,
  );
  const results = new AbResultsService(
    prisma as unknown as PrismaService,
    experiments,
    attribution,
  );

  /** A DRAFT of store A on the mug with valid CSS. */
  const createDraft = (
    over: Partial<Parameters<typeof experiments.create>[1]> = {},
  ) =>
    experiments.create(
      ADMIN,
      {
        store_id: IDS.storeA,
        name: 'Buy button colour',
        css: CSS,
        products: [{ kind: 'product', id: IDS.mug }],
        ...over,
      },
      META,
    );

  /** A RUNNING experiment of store A on the mug. */
  const createRunning = async (
    over: Partial<Parameters<typeof experiments.create>[1]> = {},
  ) => {
    const draft = await createDraft(over);
    return experiments.start(ADMIN, draft.id, META);
  };

  /** Audit actions recorded so far, in order. */
  const actions = () =>
    audit.record.mock.calls.map((call) => String(call[0].action));

  /** Counter rows of an experiment summed per variant. */
  const totals = (experimentId: string) => {
    const sum = (variant: AbVariant) => {
      const rows = prisma.db.abExperimentDaily.filter(
        (r) => r.experiment_id === experimentId && r.variant === variant,
      );
      const of = (column: string) =>
        rows.reduce((n, r) => n + Number(r[column] ?? 0), 0);
      return {
        visitors: of('visitors'),
        add_to_cart: of('add_to_cart'),
        checkout_started: of('checkout_started'),
        orders: of('orders'),
        revenue: Math.round(of('revenue') * 100) / 100,
        target_missing: of('target_missing'),
        js_errors: of('js_errors'),
      };
    };
    return { A: sum('A'), B: sum('B') };
  };

  return {
    db,
    prisma,
    apps,
    revalidation,
    audit,
    cache,
    clock,
    experiments,
    beacon,
    attribution,
    results,
    createDraft,
    createRunning,
    actions,
    totals,
  };
}

export type AbHarness = ReturnType<typeof buildAb>;

/** Deterministic visitor ids that the server puts into `variant`. */
export function visitorIds(
  experimentId: string,
  variant: AbVariant,
  count: number,
  split = 50,
  prefix = 'visitor',
): string[] {
  const out: string[] = [];
  for (let i = 0; out.length < count; i++) {
    const vid = `${prefix}-${String(i).padStart(12, '0')}`;
    if (abVariant(vid, experimentId, split) === variant) out.push(vid);
  }
  return out;
}

/** The `code` of a rejected coded HttpException. */
export async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    const response = (err as { response?: { code?: string } }).response;
    return response?.code ?? `no code: ${String(err)}`;
  }
  return 'resolved';
}

/** The whole coded answer of a rejected HttpException. */
export async function errorOf(
  promise: Promise<unknown>,
): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (err) {
    return {
      http: (err as { status?: number }).status,
      ...((err as { response?: Record<string, unknown> }).response ?? {}),
    };
  }
  return { resolved: true };
}
