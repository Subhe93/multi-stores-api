/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument -- report JSON is untyped in tests */
/*
 * Tests of the fixes made after the phase 1 reviews (plans/namez-business/
 * PHASE1-DEPLOY.md lists the findings). Pure units: no database, no network.
 */
import type { CryptoService } from '../../common/crypto/crypto.service';
import type { PrismaService } from '../../prisma/prisma.service';
import { JsonArrayScanner } from './connectors/json-array-scanner';
import { isAllowedMediaUrl } from './connectors/normalize.util';
import { RolyConnector } from './connectors/roly/roly.connector';
import {
  normalizeCatalogRow,
  normalizeModelId,
} from './connectors/roly/roly.normalize';
import { ROLY_SHAPES } from './connectors/roly/roly.shapes';
import { checkEnvelope, checkRows } from './connectors/shape-check';
import { SupplierBudget } from './connectors/supplier-budget';
import type {
  ConnectorIssue,
  ShapeObservation,
} from './connectors/supplier-connector';
import {
  KEYS_FOUND_KEY_MAX,
  KEYS_FOUND_MAX,
  SupplierError,
  SupplierShapeError,
} from './connectors/supplier-errors';
import { SupplierRunner } from './runner/supplier-runner';
import type { DryRunExecutor } from './runs/dry-run.executor';
import type { RunClaimService } from './runs/run-claim.service';
import { RunClaimService as RealClaims } from './runs/run-claim.service';
import { ReportBuilder, type ReportMeta } from './runs/run-report';
import { emptyRunStats, plannedCalls, RunSink } from './runs/run-state';
import {
  CALL_RETRY_RESERVE,
  MAX_CALLS_PER_RUN,
} from './supplier-sync.constants';
import { resolveConfig, toRunView, type RunRow } from './supplier-sync.views';

const MEDIA = ['.gorfactory.es'];
const IMG = 'https://static.gorfactory.es/documented';

function sink() {
  const issues: ConnectorIssue[] = [];
  const observations: ShapeObservation[] = [];
  return {
    issues,
    observations,
    ctx: {
      issue: (i: ConnectorIssue) => issues.push(i),
      observe: (o: ShapeObservation) => observations.push(o),
    },
  };
}

const META: ReportMeta = {
  connector: 'roly',
  environment: 'development',
  brand: 'roly_stamina',
  catalog_version: 'v2.4',
  fetch_mode: 'batched',
  langs: ['en-GB'],
  outlet_mode: 'include',
  warehouses: ['2010'],
  price_base: 'confidential',
  price_tier: 'box',
  complete: true,
  model_limit: null,
  shapes_source: 'documented',
  currency: 'EUR',
};

describe('phase 1 review fixes', () => {
  describe('supplier keys named like Object.prototype members', () => {
    // JSON.parse makes `__proto__` an own key, as a real answer would.
    const row = JSON.parse(
      '{"modelcode":"M1","itemcode":"S1","constructor":"x","toString":1,' +
        '"hasOwnProperty":null,"__proto__":{"polluted":true},"valueOf":"v"}',
    ) as Record<string, unknown>;

    it('are unknown fields of the row, not a crash', () => {
      const s = sink();
      const out = checkRows(
        'GET catalog',
        ROLY_SHAPES.catalogRow,
        [row],
        s.ctx,
        'itemcode',
      );
      expect(out).toHaveLength(1);
      expect(s.issues).toHaveLength(0);
      const unknown = s.observations
        .filter((o) => o.kind === 'field' && !o.known)
        .map((o) => (o.kind === 'field' ? o.field : ''))
        .sort();
      expect(unknown).toEqual(
        [
          '__proto__',
          'constructor',
          'hasOwnProperty',
          'toString',
          'valueOf',
        ].sort(),
      );
      // The checked row kept its normal prototype.
      expect(Object.getPrototypeOf(out[0])).toBe(Object.prototype);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('do not hide a missing required field or a missing envelope key', () => {
      // `constructor` is inherited by every object: it must not count as
      // "present".
      const shape = {
        level: 'x[]',
        group: 'models' as const,
        fields: { constructor: { types: ['string' as const], required: true } },
      };
      expect(() => checkRows('GET x', shape, [{ a: 1 }], sink().ctx)).toThrow(
        SupplierShapeError,
      );
      expect(() => checkEnvelope('GET x', {}, ['toString'])).toThrow(
        SupplierShapeError,
      );
    });

    it('normalize and count without touching a prototype', () => {
      const v = normalizeCatalogRow(row, { mediaHostSuffixes: MEDIA })?.variant;
      expect(v).toBeDefined();
      expect(Object.keys(v!.extra).sort()).toEqual(
        ['constructor', 'toString', 'valueOf'].sort(),
      );
      const stats = emptyRunStats();
      const runSink = new RunSink(stats);
      for (const field of ['constructor', '__proto__', 'toString']) {
        for (let i = 0; i < 2; i++) {
          runSink.observe({
            kind: 'field',
            level: 'catalog.item[]',
            field,
            known: false,
            count: 1,
            types: ['string'],
          });
        }
      }
      const fields = JSON.parse(JSON.stringify(stats.shape.fields))[
        'catalog.item[]'
      ];
      expect(Object.keys(fields).sort()).toEqual(
        ['__proto__', 'constructor', 'toString'].sort(),
      );
      for (const name of Object.keys(fields)) {
        expect(fields[name]).toEqual({
          known: false,
          count: 2,
          types: ['string'],
        });
      }
    });

    it('are plain keys in the report counters', () => {
      const b = new ReportBuilder(META, () => 0.5);
      for (const family of ['constructor', '__proto__', 'constructor']) {
        b.addModel({
          supplier_code: `M-${family}-${Math.random()}`,
          model_id: null,
          origin: null,
          gender: 'toString',
          family,
          variant_count: 0,
          raw: {},
        });
      }
      const r = b.build(emptyRunStats()).report as Record<string, any>;
      expect(r.counts.models.by_family_top).toEqual([
        { family: 'constructor', n: 2 },
        { family: '__proto__', n: 1 },
      ]);
      expect(r.counts.models.by_gender).toEqual({ toString: 3 });
    });
  });

  describe('shape error detail', () => {
    it('bounds the supplier key names it carries', () => {
      const keys = Array.from({ length: 300 }, (_x, i) => `K${i}`.repeat(60));
      const e = new SupplierShapeError({
        where: 'GET catalog',
        path: '$.item',
        expected: 'array',
        actual: 'missing',
        keys_found: keys,
      });
      expect(e.detail.keys_found).toHaveLength(KEYS_FOUND_MAX);
      for (const k of e.detail.keys_found!) {
        expect(k.length).toBeLessThanOrEqual(KEYS_FOUND_KEY_MAX);
      }
      expect(JSON.stringify(e.detail).length).toBeLessThan(2_500);
    });
  });

  describe('Roly normalizer', () => {
    const variant = (extra: Record<string, unknown>) =>
      normalizeCatalogRow(
        { modelcode: 'M1', itemcode: 'S1', ...extra },
        { mediaHostSuffixes: MEDIA },
      )?.variant ?? null;

    it('keeps the first entry of a list in the variant picture', () => {
      const v = variant({ productimage: `${IMG}/a.jpg, ${IMG}/b.jpg` });
      expect(v).toMatchObject({ image: `${IMG}/a.jpg`, image_dropped: false });
      // The whole list would parse as ONE valid URL on the media host.
      expect(isAllowedMediaUrl(`${IMG}/a.jpg,${IMG}/b.jpg`, MEDIA)).toBe(true);
      expect(variant({ productimage: ` ;${IMG}/c.jpg` })?.image).toBe(
        `${IMG}/c.jpg`,
      );
      expect(
        variant({ productimage: `https://evil.test/a.jpg;${IMG}/b.jpg` }),
      ).toMatchObject({ image: null, image_dropped: true });
      expect(variant({ productimage: 'NULL' })).toMatchObject({
        image: null,
        image_dropped: false,
      });
    });

    it('keeps an unknown field as bounded text and drops lists and objects', () => {
      const v = variant({
        newfield: 'x'.repeat(5000),
        newcount: 7,
        newlist: [{ A: 1 }],
        newobject: { A: 1 },
        newnull: null,
      });
      expect(Object.keys(v!.extra).sort()).toEqual(['newcount', 'newfield']);
      expect((v!.extra.newfield as string).length).toBe(200);
      // An unknown field never fails the row.
      const s = sink();
      checkRows(
        'GET catalog',
        ROLY_SHAPES.catalogRow,
        [{ modelcode: 'M1', itemcode: 'S1', newlist: [{ A: 1 }] }],
        s.ctx,
      );
      expect(s.observations.filter((o) => o.kind === 'row_mismatch')).toEqual(
        [],
      );
    });

    it('refuses a key code longer than its ledger column instead of cutting it', () => {
      const long = 'X'.repeat(65);
      expect(variant({ itemcode: long })).toBeNull();
      expect(variant({ modelcode: long })).toBeNull();
      expect(variant({ itemcode: 'X'.repeat(64) })).not.toBeNull();
      // A model id travels in a query string: 32 characters, a closed set.
      expect(normalizeModelId('1'.repeat(33))).toBeNull();
      expect(normalizeModelId('1'.repeat(32))).toEqual({ id: '1'.repeat(32) });
      for (const id of ['64;24', '64 24', '64&brand=x', '', null, {}, ['1']]) {
        expect(normalizeModelId(id)).toBeNull();
      }
    });

    it('refuses a media address on another port', () => {
      expect(
        isAllowedMediaUrl('https://static.gorfactory.es:8443/a', MEDIA),
      ).toBe(false);
      expect(
        isAllowedMediaUrl('https://static.gorfactory.es:443/a', MEDIA),
      ).toBe(true);
    });
  });

  describe('call budget', () => {
    it('ends a long wait at once when the run is stopped', async () => {
      const abort = new AbortController();
      let wake: (() => void) | undefined;
      const budget = new SupplierBudget({
        signal: abort.signal,
        now: () => 0,
        // A wait that would never end by itself (a 120 s Retry-After).
        sleep: () =>
          new Promise<void>((resolve) => {
            wake = resolve;
          }),
      });
      await budget.run('a', () => Promise.resolve({ value: 1, bytes: 1 }));
      const second = budget.run('a', () =>
        Promise.resolve({ value: 2, bytes: 1 }),
      );
      await new Promise((r) => setImmediate(r));
      expect(wake).toBeDefined();
      abort.abort('shutdown');
      await expect(second).rejects.toMatchObject({
        code: 'SUPPLIER_CANCELLED',
        shutdown: true,
      });
    });

    it('plans the calls of a run: price list + batches x languages + warehouses', () => {
      const plan = (models: number, batch: number, langs = 1, warehouses = 1) =>
        plannedCalls({ models, batch, langs, warehouses });
      // One pass is enough: every row says whether it is an outlet item.
      expect(plan(1978, 25)).toEqual({ batches: 80, langs: 1, calls: 82 });
      expect(plan(1978, 25, 2).calls).toBe(162);
      expect(plan(1978, 25, 2, 4).calls).toBe(165);
      // The whole catalogue in two languages fits with the retry reserve;
      // a batch of 10 does not.
      const room = MAX_CALLS_PER_RUN - CALL_RETRY_RESERVE - 4;
      expect(plan(1978, 25, 2, 4).calls).toBeLessThanOrEqual(room);
      expect(plan(1978, 10, 2, 4).calls).toBeGreaterThan(room);
      expect(
        plannedCalls({ models: 47, batch: 10, langs: 1, warehouses: 0 }).calls,
      ).toBe(6);
      // The whole brand as one stream: one catalogue call per language.
      expect(
        plannedCalls({
          models: 1978,
          batch: 25,
          langs: 2,
          warehouses: 1,
          stream: true,
        }),
      ).toEqual({ batches: 1, langs: 2, calls: 4 });
    });
  });

  describe('model list', () => {
    it('treats one oversized element as too large, without a retry', () => {
      const scanner = new JsonArrayScanner('data', () => undefined, 50);
      let caught: unknown;
      try {
        scanner.write(`{"data":[{"x":"${'y'.repeat(200)}"}]}`);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(SupplierError);
      expect(caught).toMatchObject({
        code: 'SUPPLIER_TOO_LARGE',
        retryable: false,
      });
    });
  });

  describe('views', () => {
    it('never resolves a details batch above the connector limit', () => {
      const caps = new RolyConnector().capabilities();
      expect(resolveConfig({ detail_batch: 50 }, caps).detail_batch).toBe(25);
      expect(resolveConfig({ detail_batch: 0 }, caps).detail_batch).toBe(1);
      expect(resolveConfig({ detail_batch: 10 }, caps).detail_batch).toBe(10);
      expect(resolveConfig({}, caps).detail_batch).toBe(25);
    });

    it('tells the dashboard that a stop was asked for', () => {
      const row: RunRow = {
        id: 'r',
        kind: 'IMPORT',
        mode: 'DRY_RUN',
        status: 'RUNNING',
        options: {},
        progress: null,
        stats: null,
        issue_count: 0,
        error: null,
        attempt: 1,
        heartbeat_at: null,
        created_at: new Date(),
        started_at: null,
        finished_at: null,
        report_bytes: null,
      };
      expect(toRunView(row).cancel_requested).toBe(false);
      expect(
        toRunView({ ...row, cancel_requested_at: new Date() }).cancel_requested,
      ).toBe(true);
    });
  });

  describe('report', () => {
    it('samples zero-price VARIANTS (sku, model, colour, size)', () => {
      const b = new ReportBuilder(META, () => 0.5);
      b.addVariant({
        supplier_sku: 'S1',
        model_code: 'M1',
        ean: null,
        cost_amount: '0',
        price_base_amount: '0',
        raw: { text: { 'en-GB': { color_src: 'White', size: 'M' } } },
      });
      const r = b.build(emptyRunStats()).report as Record<string, any>;
      expect(r.samples.zero_price).toEqual([
        {
          sku: 'S1',
          model: 'M1',
          color: 'White',
          size: 'M',
          price: '0',
          price_base: '0',
          ean: null,
        },
      ]);
    });

    it('keeps duplicates inside a details answer apart from list duplicates', () => {
      const stats = emptyRunStats();
      stats.list_duplicates = 1;
      stats.issues.by_code = { DUPLICATE_MODEL: 3 };
      const r = new ReportBuilder(META).build(stats).report as Record<
        string,
        any
      >;
      expect(r.counts.models.duplicates).toBe(1);
      expect(r.counts.models.duplicates_in_details).toBe(2);
    });
  });

  describe('runner', () => {
    const prismaWith = (
      store: { store_type: string } | null,
      app: { available: boolean; enabled: boolean } | null,
    ) => {
      const calls: string[] = [];
      const prisma = {
        store: {
          findUnique: (args: { select: unknown }) => {
            calls.push(`store:${JSON.stringify(args.select)}`);
            return Promise.resolve(store);
          },
        },
        storeApp: {
          findUnique: (args: { where: unknown; select: unknown }) => {
            calls.push(`storeApp:${JSON.stringify(args.where)}`);
            return Promise.resolve(app);
          },
        },
      } as unknown as PrismaService;
      const runner = new SupplierRunner(
        prisma,
        null as unknown as CryptoService,
        null as unknown as RunClaimService,
        null as unknown as DryRunExecutor,
      );
      return { runner, calls };
    };

    it('lets a run start only for an independent store with the app on', async () => {
      const on = { available: true, enabled: true };
      const cases: [
        { store_type: string } | null,
        { available: boolean; enabled: boolean } | null,
        string,
      ][] = [
        [{ store_type: 'INDEPENDENT' }, on, 'ok'],
        [{ store_type: 'INDEPENDENT' }, null, 'app_off'],
        [
          { store_type: 'INDEPENDENT' },
          { available: false, enabled: true },
          'app_off',
        ],
        [
          { store_type: 'INDEPENDENT' },
          { available: true, enabled: false },
          'app_off',
        ],
        [{ store_type: 'MARKETPLACE' }, on, 'store_gone'],
        [null, on, 'store_gone'],
      ];
      for (const [store, app, expected] of cases) {
        expect(await prismaWith(store, app).runner.storeGate('s1')).toBe(
          expected,
        );
      }
      const { runner, calls } = prismaWith({ store_type: 'INDEPENDENT' }, on);
      await runner.storeGate('s1');
      expect(calls).toEqual([
        'store:{"store_type":true}',
        'storeApp:{"store_id_app_key":{"store_id":"s1","app_key":"supplier_sync"}}',
      ]);
    });

    it('gives every runner process its own owner id', () => {
      const claims = new RealClaims(null as unknown as PrismaService);
      const owner = claims.owner();
      expect(owner).toBe(claims.owner());
      expect(owner.length).toBeLessThanOrEqual(128);
      // <instance id>#<pid>.<random>
      expect(owner).toMatch(new RegExp(`#${process.pid}\\.[0-9a-f]{8}$`));
    });
  });
});
