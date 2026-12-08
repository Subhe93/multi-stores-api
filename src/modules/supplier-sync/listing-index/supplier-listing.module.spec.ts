import 'reflect-metadata';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { LISTING_INDEX_PORT } from '../../../common/ports/listing-index.port';
import { RevalidationService } from '../../../common/revalidation/revalidation.service';
import { buildStorefrontApps } from '../../store-apps/storefront-apps';
import {
  STORE_APP_KEYS,
  STORE_APPS,
} from '../../../common/store-apps/store-apps.registry';
import { PrismaService } from '../../../prisma/prisma.service';
import { StoreAppsService } from '../../store-apps/store-apps.service';
import { MarketPricingService } from '../../markets/market-pricing.service';
import { MarketsContextService } from '../../markets/markets-context.service';
import { MarketsModule } from '../../markets/markets.module';
import { ListingIndexRebuildService } from './listing-index-rebuild.service';
import { ListingIndexService } from './listing-index.service';
import { SupplierListingModule } from './supplier-listing.module';

// The globals SupplierListingModule relies on (global modules in the
// application).
@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: {} },
    { provide: StoreAppsService, useValue: {} },
    { provide: RevalidationService, useValue: {} },
  ],
  exports: [PrismaService, StoreAppsService, RevalidationService],
})
class GlobalsModule {}

// Stands in for MarketsModule (its own graph is not under test here): the
// two services the listing module takes from it.
@Module({
  providers: [
    { provide: MarketsContextService, useValue: {} },
    { provide: MarketPricingService, useValue: {} },
  ],
  exports: [MarketsContextService, MarketPricingService],
})
class MarketsStubModule {}

const SRC = join(__dirname, '..', '..', '..');
const read = (...parts: string[]) => readFileSync(join(SRC, ...parts), 'utf8');

describe('SupplierListingModule', () => {
  it('takes its two market services from MarketsModule, which exports them', () => {
    const exported = Reflect.getMetadata('exports', MarketsModule) as unknown[];
    expect(exported).toEqual(
      expect.arrayContaining([MarketsContextService, MarketPricingService]),
    );
    expect(Reflect.getMetadata('imports', SupplierListingModule)).toEqual([
      MarketsModule,
    ]);
  });

  it('resolves with the global modules and binds the listing port to the read service', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [GlobalsModule, SupplierListingModule],
    })
      .overrideModule(MarketsModule)
      .useModule(MarketsStubModule)
      .compile();
    await moduleRef.init();
    expect(moduleRef.get(LISTING_INDEX_PORT, { strict: false })).toBe(
      moduleRef.get(ListingIndexService),
    );
    expect(moduleRef.get(ListingIndexRebuildService)).toBeInstanceOf(
      ListingIndexRebuildService,
    );
    await moduleRef.close();
  });

  it('is imported by the application module', () => {
    expect(read('app.module.ts')).toMatch(/^\s+SupplierListingModule,$/m);
  });

  it('the storefront module imports nothing of the app; the service only the port file', () => {
    const dir = join(SRC, 'modules', 'storefront');
    const files = readdirSync(dir).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'),
    );
    expect(files).toContain('storefront.module.ts');
    for (const f of files) {
      expect(readFileSync(join(dir, f), 'utf8')).not.toMatch(
        /from '[^']*supplier-sync/,
      );
    }
    expect(read('modules', 'storefront', 'storefront.module.ts')).not.toMatch(
      /listing-index|LISTING_INDEX_PORT|SupplierListing/,
    );
    expect(read('modules', 'storefront', 'storefront.service.ts')).toContain(
      "from '../../common/ports/listing-index.port'",
    );
  });

  it('the port file holds types and a symbol only (type-only imports)', () => {
    const port = read('common', 'ports', 'listing-index.port.ts');
    const imports = port.match(/^import .*$/gm) ?? [];
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line).toMatch(/^import type /);
  });

  it('the app writes no existing table and never names sku or cost_price', () => {
    for (const f of [
      'listing-index-rebuild.service.ts',
      'listing-index.service.ts',
      'listing-index.sql.ts',
      'listing-index.rows.ts',
      'listing-card-summary.ts',
    ]) {
      const code = read('modules', 'supplier-sync', 'listing-index', f)
        // Comments may name what the code never touches.
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      expect(code).not.toMatch(/\bsku\b|cost_price/);
      // Raw writes name a SupplierListing* table only.
      for (const m of code.matchAll(
        /(INSERT INTO|UPDATE|DELETE FROM)\s+"(\w+)"/g,
      )) {
        expect(m[2]).toMatch(/^SupplierListing/);
      }
      // Prisma writes go to the supplierListing* delegates only.
      for (const m of code.matchAll(
        /prisma\.(\w+)\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/g,
      )) {
        expect(m[1]).toMatch(/^supplierListing/);
      }
    }
  });
});

describe('supplier_sync registry entry', () => {
  it('is an independent-only app that exposes nothing to the storefront', () => {
    expect(STORE_APP_KEYS).toContain('supplier_sync');
    expect(STORE_APPS.supplier_sync).toEqual({
      key: 'supplier_sync',
      name_key: 'supplier_sync.name',
      description_key: 'supplier_sync.description',
      requires_independent: true,
      depends_on: [],
      expose_settings_to_storefront: false,
    });
  });

  it('a store without rows gets no apps in its storefront payload; an enabled row adds the flag only', () => {
    expect(buildStorefrontApps([])).toEqual({});
    const withRow = buildStorefrontApps([
      {
        app_key: 'supplier_sync',
        available: true,
        enabled: true,
        settings: { listing_unpaged_cap: 40 },
      },
    ] as unknown as Parameters<typeof buildStorefrontApps>[0]);
    expect(withRow).toEqual({ supplier_sync: { enabled: true } });
  });
});
