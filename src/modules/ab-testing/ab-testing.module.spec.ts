import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { AB_ATTRIBUTION_PORT } from '../../common/ports/ab-attribution.port';
import { RevalidationService } from '../../common/revalidation/revalidation.service';
import { validateStoreAppSettings } from '../../common/store-apps/settings-validators';
import {
  STORE_APP_KEYS,
  STORE_APPS,
} from '../../common/store-apps/store-apps.registry';
import { PrismaService } from '../../prisma/prisma.service';
import { RetentionService } from '../retention/retention.service';
import { ReauthService } from '../security/reauth.service';
import { SecurityAuditService } from '../security/security-audit.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { AbAttributionService } from './ab-attribution.service';
import { AbExperimentsService } from './ab-experiments.service';
import { AbResultsService } from './ab-results.service';
import {
  DEFAULT_AB_TESTING_SETTINGS,
  normalizeAbTestingSettings,
  validateAbTestingSettings,
} from './ab-testing-settings';
import { AbTestingModule } from './ab-testing.module';
import { cleanAbCheckout } from './dto/ab-checkout';

jest.mock('../storefront/storefront.service', () => ({
  resolveProductTargetBySlug: jest.fn(),
}));

const registerTask = jest.fn();

// The globals AbTestingModule relies on (global modules in the application).
@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: {} },
    { provide: StoreAppsService, useValue: {} },
    { provide: RevalidationService, useValue: {} },
    { provide: SecurityAuditService, useValue: {} },
    { provide: ReauthService, useValue: {} },
    { provide: RetentionService, useValue: { registerTask } },
  ],
  exports: [
    PrismaService,
    StoreAppsService,
    RevalidationService,
    SecurityAuditService,
    ReauthService,
    RetentionService,
  ],
})
class GlobalsModule {}

describe('AbTestingModule', () => {
  it('resolves with nothing but the global modules and exports the attribution port', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        GlobalsModule,
        ThrottlerModule.forRoot([{ ttl: 60000, limit: 300 }]),
        AbTestingModule,
      ],
    }).compile();
    await moduleRef.init();
    expect(moduleRef.get(AbExperimentsService)).toBeInstanceOf(
      AbExperimentsService,
    );
    expect(moduleRef.get(AbResultsService)).toBeInstanceOf(AbResultsService);
    // The port IS the attribution service (one instance).
    expect(moduleRef.get(AB_ATTRIBUTION_PORT, { strict: false })).toBe(
      moduleRef.get(AbAttributionService),
    );
    // The daily cleanup is registered with the retention runner.
    expect(registerTask).toHaveBeenCalledTimes(1);
    expect(registerTask).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'ab-testing' }),
    );
    await moduleRef.close();
  });

  it('is imported by the application and by the two modules that fire its hooks', () => {
    for (const file of [
      '../../app.module.ts',
      '../orders/orders.module.ts',
      '../payments/payments.module.ts',
    ]) {
      const source = readFileSync(join(__dirname, file), 'utf8');
      // One entry of the module's `imports` list.
      expect(source).toMatch(/^\s+AbTestingModule,\r?$/m);
    }
  });
});

describe('ab_testing in the store apps registry', () => {
  it('is registered, needs no payment mode and exposes no setting to the storefront', () => {
    expect(STORE_APP_KEYS).toContain('ab_testing');
    expect(STORE_APPS.ab_testing).toMatchObject({
      key: 'ab_testing',
      requires_independent: false,
      depends_on: [],
      expose_settings_to_storefront: false,
    });
  });

  it('settings: only require_consent, a boolean', () => {
    expect(validateAbTestingSettings({})).toEqual({ ok: true, errors: [] });
    expect(validateAbTestingSettings({ require_consent: true }).ok).toBe(true);
    expect(validateAbTestingSettings({ require_consent: false }).ok).toBe(true);
    for (const bad of [
      null,
      [],
      'x',
      { require_consent: 'yes' },
      { require_consent: 1 },
      { split: 50 },
      { require_consent: true, extra: 1 },
    ]) {
      expect(validateAbTestingSettings(bad).ok).toBe(false);
    }
    // The generic validator table routes the key to the same check.
    expect(validateStoreAppSettings('ab_testing', { split: 50 })).toEqual([
      'Unknown setting "split".',
    ]);
    expect(
      validateStoreAppSettings('ab_testing', { require_consent: true }),
    ).toEqual([]);
  });

  it('runtime read is lenient: anything but true means no consent needed', () => {
    expect(DEFAULT_AB_TESTING_SETTINGS).toEqual({ require_consent: false });
    for (const raw of [
      undefined,
      null,
      [],
      'x',
      {},
      { require_consent: 'true' },
    ]) {
      expect(normalizeAbTestingSettings(raw)).toEqual({
        require_consent: false,
      });
    }
    expect(normalizeAbTestingSettings({ require_consent: true, x: 1 })).toEqual(
      { require_consent: true },
    );
  });
});

describe('cleanAbCheckout (the `ab` field of a checkout body)', () => {
  const vid = 'abcdefghijklmnopqrstuv';
  const id = (n: number) =>
    `e0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  it('keeps a valid visitor id and valid experiment ids', () => {
    expect(cleanAbCheckout({ vid, experiments: [id(1), id(2)] })).toEqual({
      vid,
      experiments: [id(1), id(2)],
    });
  });

  it('drops what is malformed, never throws', () => {
    for (const raw of [
      undefined,
      null,
      '',
      7,
      [],
      {},
      { vid },
      { experiments: [id(1)] },
      { vid: 'short', experiments: [id(1)] },
      { vid: 1234567890123456, experiments: [id(1)] },
      { vid, experiments: id(1) },
      { vid, experiments: [] },
      { vid, experiments: ['x', 1, null, {}] },
    ]) {
      expect(cleanAbCheckout(raw)).toBeNull();
    }
  });

  it('skips bad ids, deduplicates (case-insensitive) and caps the list at 10', () => {
    expect(
      cleanAbCheckout({
        vid,
        experiments: ['nope', id(1), id(1).toUpperCase(), 5, id(2)],
        variant: 'B',
      }),
    ).toEqual({ vid, experiments: [id(1), id(2)] });
    const many = Array.from({ length: 500 }, (_, i) => id(i + 1));
    expect(cleanAbCheckout({ vid, experiments: many })?.experiments).toEqual(
      many.slice(0, 10),
    );
  });
});
