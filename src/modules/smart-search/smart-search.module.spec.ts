/* eslint-disable @typescript-eslint/no-unsafe-return -- in-memory Prisma fake rows are untyped in tests */
import 'reflect-metadata';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException, Global, Module } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { AuthGuard } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { REQUIRE_APP_KEY } from '../../common/decorators';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import {
  RequireAppGuard,
  type RequestWithAppStore,
} from '../../common/guards/require-app.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import {
  PRODUCT_SEARCH_PORT,
  SEARCH_DIRTY_PORT,
} from '../../common/ports/product-search.port';
import { PrismaService } from '../../prisma/prisma.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { SearchDirtyService } from './search-dirty.service';
import { SearchIndexService } from './search-index.service';
import { SearchIndexWorker } from './search-index.worker';
import { SearchMatchService } from './search-match.service';
import { SmartSearchModule } from './smart-search.module';
import { SmartSearchOwnerController } from './smart-search.owner.controller';
import { emptyDb, fakePrisma } from './testing/search-prisma.mockspec';

// The globals SmartSearchModule relies on (global modules in the application).
@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: {} },
    { provide: StoreAppsService, useValue: {} },
  ],
  exports: [PrismaService, StoreAppsService],
})
class GlobalsModule {}

const SRC = join(__dirname, '..', '..');
const read = (...parts: string[]) => readFileSync(join(SRC, ...parts), 'utf8');
const withoutComments = (code: string) =>
  code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('SmartSearchModule', () => {
  const previous = process.env.SEARCH_INDEX_WORKER;
  beforeAll(() => {
    process.env.SEARCH_INDEX_WORKER = 'off';
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.SEARCH_INDEX_WORKER;
    else process.env.SEARCH_INDEX_WORKER = previous;
  });

  it('resolves with the global modules and binds both ports', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [GlobalsModule, SmartSearchModule],
    })
      .overrideGuard(AuthGuard('jwt'))
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RequireAppGuard)
      .useValue({ canActivate: () => true })
      .compile();
    await moduleRef.init();
    expect(moduleRef.get(PRODUCT_SEARCH_PORT, { strict: false })).toBe(
      moduleRef.get(SearchMatchService),
    );
    expect(moduleRef.get(SEARCH_DIRTY_PORT, { strict: false })).toBe(
      moduleRef.get(SearchDirtyService),
    );
    expect(moduleRef.get(SearchIndexWorker)).toBeInstanceOf(SearchIndexWorker);
    await moduleRef.close();
  });

  it('imports no other module and is imported by the application module', () => {
    expect(Reflect.getMetadata('imports', SmartSearchModule)).toBeUndefined();
    expect(read('app.module.ts')).toMatch(/^\s+SmartSearchModule,$/m);
  });

  it('the dirty service depends on PrismaService alone (no cycle through RevalidationService)', () => {
    expect(
      Reflect.getMetadata('design:paramtypes', SearchDirtyService),
    ).toEqual([PrismaService]);
    expect(
      Reflect.getMetadata('design:paramtypes', SearchIndexService),
    ).toEqual([PrismaService]);
  });

  it('the storefront module imports nothing of the app', () => {
    const dir = join(SRC, 'modules', 'storefront');
    const files = readdirSync(dir).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'),
    );
    expect(files).toContain('storefront.module.ts');
    for (const f of files) {
      expect(readFileSync(join(dir, f), 'utf8')).not.toMatch(
        /from '[^']*modules\/smart-search|from '\.\.\/smart-search/,
      );
    }
  });

  it('the port file holds types and symbols only (no import)', () => {
    const port = read('common', 'ports', 'product-search.port.ts');
    expect(port.match(/^import .*$/gm) ?? []).toEqual([]);
    expect(withoutComments(port)).not.toMatch(/\bclass\b|\bfunction\b/);
  });

  it('the app writes its own four tables only and uses no extension', () => {
    const dir = join(SRC, 'modules', 'smart-search');
    const files = readdirSync(dir).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'),
    );
    expect(files.length).toBeGreaterThan(8);
    for (const f of files) {
      const code = withoutComments(readFileSync(join(dir, f), 'utf8'));
      for (const m of code.matchAll(
        /(INSERT INTO|UPDATE|DELETE FROM)\s+"(\w+)"/g,
      )) {
        expect(m[2]).toMatch(/^StoreSearch/);
      }
      for (const m of code.matchAll(
        /(?:prisma|tx)\.(\w+)\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/g,
      )) {
        expect(m[1]).toMatch(/^storeSearch(Doc|Term|State|Dirty)$/);
      }
      // No extension function or operator (pg_trgm, unaccent, pgvector).
      expect(code).not.toMatch(
        /similarity\(|unaccent\(|word_similarity|<->|<=>|tsvector|to_tsquery|CREATE EXTENSION/i,
      );
      expect(code).not.toMatch(/cost_price|cost_amount/);
    }
  });

  it('the migration is additive: new tables only, no foreign key, no extension', () => {
    const sql = readFileSync(
      join(
        SRC,
        '..',
        'prisma',
        'migrations',
        '20261229120000_m192_smart_search',
        'migration.sql',
      ),
      'utf8',
    );
    const statements = sql
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n');
    expect(statements).toMatch(/^SET lock_timeout = '5s';/m);
    expect(statements.match(/CREATE TABLE "(\w+)"/g)).toEqual([
      'CREATE TABLE "StoreSearchDoc"',
      'CREATE TABLE "StoreSearchTerm"',
      'CREATE TABLE "StoreSearchState"',
      'CREATE TABLE "StoreSearchDirty"',
    ]);
    expect(statements).not.toMatch(
      /ALTER TABLE|FOREIGN KEY|REFERENCES|CREATE EXTENSION|DROP |INSERT |UPDATE |CONCURRENTLY/i,
    );
    for (const m of statements.matchAll(/CREATE INDEX "\w+" ON "(\w+)"/g)) {
      expect(m[1]).toMatch(/^StoreSearch/);
    }
    // After the other session's migration.
    const dirs = readdirSync(join(SRC, '..', 'prisma', 'migrations')).sort();
    expect(dirs.indexOf('20261229120000_m192_smart_search')).toBeGreaterThan(
      dirs.indexOf('20261228120000_m191_push_devices'),
    );
  });
});

describe('SmartSearchOwnerController', () => {
  it('sits behind JWT, the CREATOR role and the smart_search app, like feeds/my', () => {
    expect(Reflect.getMetadata(PATH_METADATA, SmartSearchOwnerController)).toBe(
      'smart-search/my',
    );
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      SmartSearchOwnerController,
    ) as unknown[];
    expect(guards).toHaveLength(3);
    expect(guards[0]).toBe(AuthGuard('jwt'));
    expect(guards[1]).toBe(RolesGuard);
    expect(guards[2]).toBe(RequireAppGuard);
    expect(
      Reflect.getMetadata(REQUIRE_APP_KEY, SmartSearchOwnerController),
    ).toBe('smart_search');
    expect(Reflect.getMetadata(ROLES_KEY, SmartSearchOwnerController)).toEqual([
      'CREATOR',
    ]);
    const handler = (name: 'status' | 'rebuild') =>
      Object.getOwnPropertyDescriptor(
        SmartSearchOwnerController.prototype,
        name,
      )?.value as object;
    expect(Reflect.getMetadata(PATH_METADATA, handler('status'))).toBe(
      'status',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler('rebuild'))).toBe(
      'rebuild',
    );
  });

  function controller() {
    const db = emptyDb();
    const prisma = fakePrisma(db);
    const index = new SearchIndexService(prisma);
    const dirty = new SearchDirtyService(prisma);
    return { db, ctrl: new SmartSearchOwnerController(index, dirty) };
  }
  const req = (storeId?: string): RequestWithAppStore => ({
    appStoreId: storeId,
  });

  it('status of a store that was never built queues the first build', async () => {
    const { db, ctrl } = controller();
    expect(await ctrl.status(req('s1'))).toEqual({
      status: 'EMPTY',
      building: false,
      queued: true,
      doc_version: 0,
      doc_count: 0,
      term_count: 0,
      built_at: null,
      has_error: false,
    });
    expect(db.dirty).toHaveLength(1);
    expect(db.dirty[0].store_id).toBe('s1');
    expect((db.dirty[0].queued_at as Date).getTime()).toBe(0);
  });

  it('status of a READY index queues nothing', async () => {
    const { db, ctrl } = controller();
    const builtAt = new Date('2026-12-26T09:00:00Z');
    db.states.push({
      store_id: 's1',
      status: 'READY',
      doc_version: 4,
      doc_count: 120,
      term_count: 900,
      built_at: builtAt,
      build_started_at: null,
      last_error: null,
    });
    expect(await ctrl.status(req('s1'))).toEqual({
      status: 'READY',
      building: false,
      queued: false,
      doc_version: 4,
      doc_count: 120,
      term_count: 900,
      built_at: builtAt,
      has_error: false,
    });
    expect(db.dirty).toEqual([]);
  });

  it('rebuild queues my store now and clears the failure back-off', async () => {
    const { db, ctrl } = controller();
    db.states.push(
      {
        store_id: 's1',
        status: 'READY',
        doc_version: 4,
        doc_count: 1,
        term_count: 1,
        built_at: null,
        build_started_at: null,
        last_error: 'boom',
      },
      {
        store_id: 's2',
        status: 'READY',
        doc_version: 1,
        doc_count: 1,
        term_count: 1,
        built_at: null,
        build_started_at: null,
        last_error: 'other store',
      },
    );
    const view = await ctrl.rebuild(req('s1'));
    expect(view).toMatchObject({
      status: 'READY',
      queued: true,
      has_error: false,
    });
    expect(db.dirty.map((d) => d.store_id)).toEqual(['s1']);
    // The other store is untouched.
    expect(db.states[1].last_error).toBe('other store');
  });

  it('refuses a request the guard did not resolve a store for', async () => {
    const { db, ctrl } = controller();
    await expect(ctrl.status(req())).rejects.toBeInstanceOf(ForbiddenException);
    await expect(ctrl.rebuild(req())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(db.dirty).toEqual([]);
  });
});
