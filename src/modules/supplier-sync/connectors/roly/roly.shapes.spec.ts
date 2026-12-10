import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { readFixture } from '../../testing/fake-roly-server.mockspec';
import {
  checkEnvelope,
  checkRows,
  RowChecker,
  type LevelShape,
} from '../shape-check';
import type { ConnectorIssue, ShapeObservation } from '../supplier-connector';
import { SupplierShapeError } from '../supplier-errors';
import { CATALOG_VERSION, ROLY_CALLS } from './roly.calls';
import {
  CATALOG_V2_4_FIELDS,
  ROLY_ENVELOPES,
  ROLY_SHAPES_BY_PART,
  ROLY_FIELDS,
  ROLY_SHAPES,
  ROLY_SHAPES_SOURCE,
} from './roly.shapes';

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

const SECRET_VALUE = 'VALUE-THAT-MUST-NOT-LEAK-123';
const WHERE = ROLY_CALLS.catalog.key;

interface SwaggerProp {
  type?: string;
  nullable?: boolean;
  $ref?: string;
}
interface SwaggerSchema {
  properties: Record<string, SwaggerProp>;
}
interface SwaggerExtract {
  paths: { v1: Record<string, string[]>; v2: Record<string, string[]> };
  schemas: Record<string, SwaggerSchema>;
}

/** JSON types the table must allow for a Swagger property. */
function typesOf(prop: SwaggerProp): string[] {
  if (prop.$ref) return ['null', 'object'];
  return [prop.type ?? 'object', ...(prop.nullable ? ['null'] : [])].sort();
}

function expectTableMatchesSchema(
  shape: LevelShape,
  schema: SwaggerSchema,
  required: string[],
): void {
  const props = schema.properties;
  // No field Swagger lacks, and every Swagger field is in the table.
  expect(Object.keys(shape.fields).sort()).toEqual(Object.keys(props).sort());
  for (const [name, prop] of Object.entries(props)) {
    const rule = shape.fields[name];
    if (required.includes(name)) {
      // A key code: required here, so null is not accepted.
      expect(rule).toEqual({ types: [prop.type], required: true });
    } else {
      expect([...rule.types].sort()).toEqual(typesOf(prop));
      expect(rule.required).toBeUndefined();
    }
  }
}

describe('Roly shape table (WSCLIENTS)', () => {
  describe('against the supplier Swagger', () => {
    const extract = readFixture<SwaggerExtract>('swagger-extract.json');
    const S = extract.schemas;

    it('is probe once the Roly price tiers are probed (2026-12-10)', () => {
      expect(ROLY_SHAPES_BY_PART.price_roly_tiers).toBe('probe');
      expect(ROLY_SHAPES_SOURCE).toBe('probe');
      const src = readFileSync(join(__dirname, 'roly.shapes.ts'), 'utf8');
      expect(src).toMatch(/VERIFIED BY PROBE: EVERY PART\./);
      expect(src).not.toMatch(/PARTLY VERIFIED/);
    });

    it('holds every field of DataArticulosV1_5 with its type, and no other', () => {
      expect(Object.keys(S.DataArticulosV1_5.properties)).toHaveLength(53);
      expectTableMatchesSchema(ROLY_SHAPES.catalogRow, S.DataArticulosV1_5, [
        'itemcode',
        'modelcode',
      ]);
      // The normalizer reads every field through ROLY_FIELDS.
      expect(Object.values(ROLY_FIELDS.catalog).sort()).toEqual(
        Object.keys(S.DataArticulosV1_5.properties).sort(),
      );
    });

    it('holds ColorData, SimpleCategoryTree and CategoryTree as documented', () => {
      expectTableMatchesSchema(ROLY_SHAPES.colorData, S.ColorData, []);
      expectTableMatchesSchema(
        ROLY_SHAPES.rowCategory,
        S.SimpleCategoryTree,
        [],
      );
      expectTableMatchesSchema(ROLY_SHAPES.tree, S.CategoryTree, ['id']);
      // The two category schemas spell `branchorder` differently.
      expect(ROLY_SHAPES.tree.caseInsensitive).toBe(true);
    });

    it('names exactly the fields v2.4 adds to v2.3', () => {
      const v4 = Object.keys(S.DataArticulosV1_4.properties);
      const v5 = Object.keys(S.DataArticulosV1_5.properties);
      expect(v5.filter((f) => !v4.includes(f)).sort()).toEqual(
        [...CATALOG_V2_4_FIELDS].sort(),
      );
      expect(v4.filter((f) => !v5.includes(f))).toEqual([]);
      // Optional in the table: going back to v2.3 is one constant.
      for (const field of CATALOG_V2_4_FIELDS) {
        expect(ROLY_SHAPES.catalogRow.fields[field].required).toBeUndefined();
      }
      expect(CATALOG_VERSION).toBe('v2.4');
    });

    it('reads the envelope and the login field Swagger names', () => {
      expect(Object.keys(S.JSON_Catalog_v1_5.properties)).toEqual([
        ROLY_ENVELOPES.catalog.arrayKey,
      ]);
      expect(ROLY_FIELDS.login.token).toBe('token');
      // The login form: user name and password; `scope` is never sent.
      expect(Object.keys(S.JsonLogin.properties).sort()).toEqual([
        'password',
        'scope',
        'username',
      ]);
    });

    it('calls only paths and methods that exist in Swagger', () => {
      const paths = { ...extract.paths.v1, ...extract.paths.v2 };
      for (const call of Object.values(ROLY_CALLS)) {
        expect(Object.keys(paths)).toContain(call.path);
        expect(paths[call.path]).toContain(call.method);
      }
    });

    // The Swagger files live outside the repository; when they are there,
    // the kept copy must still equal them.
    const docs = join(
      __dirname,
      ...Array<string>(6).fill('..'),
      'client-stores',
      'namez-business',
      'supplier-docs',
    );
    const v1File = join(docs, 'wsclients-swagger-v1.json');
    const v2File = join(docs, 'wsclients-swagger-v2.json');
    const present = existsSync(v1File) && existsSync(v2File);
    (present ? it : it.skip)(
      'kept copy equals the Swagger files (skipped when client-stores/namez-business/supplier-docs is absent)',
      () => {
        const read = (file: string) =>
          (
            JSON.parse(readFileSync(file, 'utf8')) as {
              components: { schemas: Record<string, unknown> };
            }
          ).components.schemas;
        const v1 = read(v1File);
        const v2 = read(v2File);
        for (const name of ['CategoryTree', 'JsonLogin']) {
          expect(S[name]).toEqual(v1[name]);
        }
        for (const name of [
          'DataArticulosV1_4',
          'DataArticulosV1_5',
          'JSON_Catalog_v1_5',
          'ColorData',
          'SimpleCategoryTree',
        ]) {
          expect(S[name]).toEqual(v2[name]);
        }
      },
    );
  });

  describe('levels without a Swagger schema (names from the manual)', () => {
    it('matches the price and stock names without regard to case', () => {
      expect(ROLY_SHAPES.price.caseInsensitive).toBe(true);
      expect(ROLY_SHAPES.stock.caseInsensitive).toBe(true);
      const s = sink();
      const out = checkRows(
        ROLY_CALLS.pricelist.key,
        ROLY_SHAPES.price,
        [{ Productcode: 'CA64240101', Currency: 'EUR', PRICE_BOX: 2.5 }],
        s.ctx,
        ROLY_FIELDS.price.sku,
      );
      // The checked row carries the table's names.
      expect(out).toEqual([
        { productcode: 'CA64240101', currency: 'EUR', price_box: 2.5 },
      ]);
      const facts = s.observations.filter((o) => o.kind === 'fact');
      expect(facts).toEqual(
        expect.arrayContaining([
          {
            kind: 'fact',
            topic: 'field_case',
            key: 'pricelist[].productcode',
            value: 'Productcode',
          },
          {
            kind: 'fact',
            topic: 'field_case',
            key: 'pricelist[].price_box',
            value: 'PRICE_BOX',
          },
        ]),
      );
    });

    it('holds the price and stock fields of the manual', () => {
      expect(Object.keys(ROLY_SHAPES.price.fields).sort()).toEqual(
        [
          'productcode',
          'model',
          'size',
          'color',
          'outlet',
          'shop',
          'currency',
          'type',
          'packincr',
          'unitsincr',
          'price_box',
          'price_pack',
          'price_unit',
          'price_box_conf',
          'price_pack_conf',
          'price_unit_conf',
          'price_box_pvp',
          'price_pack_pvp',
          'price_unit_pvp',
          'price_1',
          'price_2',
          'price_3',
          'price_4',
          'price_1_conf',
          'price_2_conf',
          'price_3_conf',
          'price_4_conf',
          'price_1_pvp',
          'price_2_pvp',
          'price_3_pvp',
          'price_4_pvp',
          'limit_1',
          'limit_2',
          'limit_3',
        ].sort(),
      );
      expect(Object.keys(ROLY_SHAPES.stock.fields).sort()).toEqual(
        [
          'sku',
          'description',
          'onhand',
          'incoming',
          'state',
          'canteco',
          'brand',
        ].sort(),
      );
    });
  });

  describe('envelope tier (fatal)', () => {
    const key = ROLY_ENVELOPES.catalog.arrayKey;

    it('accepts the declared array', () => {
      const out = checkEnvelope(WHERE, { item: [1], extra: 1 }, [key]);
      expect(Object.keys(out)).toEqual(['item']);
    });

    it.each([
      ['an array root', [1, 2], 'array'],
      ['a string root', 'x', 'string'],
      ['null', null, 'null'],
    ])('fails on %s', (_n, body, actual) => {
      try {
        checkEnvelope(WHERE, body, [key]);
        throw new Error('expected a shape error');
      } catch (e) {
        expect(e).toBeInstanceOf(SupplierShapeError);
        const err = e as SupplierShapeError;
        expect(err.code).toBe('SUPPLIER_SHAPE_MISMATCH');
        expect(err.retryable).toBe(false);
        expect(err.detail).toMatchObject({
          where: WHERE,
          path: '$',
          expected: 'object',
          actual,
        });
      }
    });

    it('fails when the key is missing or not an array, naming path, types and keys', () => {
      try {
        checkEnvelope(
          WHERE,
          { items: [], secret: SECRET_VALUE, [SECRET_VALUE]: 1 },
          [key],
        );
        throw new Error('expected a shape error');
      } catch (e) {
        const err = e as SupplierShapeError;
        expect(err.detail).toMatchObject({
          path: '$.item',
          expected: 'array',
          actual: 'missing',
        });
        expect(err.detail.keys_found).toContain('items');
        expect(err.safeMessage).toContain('$.item expected array, got missing');
      }
      expect(() => checkEnvelope(WHERE, { item: { rows: [] } }, [key])).toThrow(
        /\$\.item expected array, got object/,
      );
    });

    it('never puts a value into the message', () => {
      try {
        checkEnvelope(WHERE, { item: SECRET_VALUE }, [key]);
        throw new Error('expected a shape error');
      } catch (e) {
        expect((e as Error).message).not.toContain(SECRET_VALUE);
        expect(JSON.stringify((e as SupplierShapeError).detail)).not.toContain(
          SECRET_VALUE,
        );
      }
    });
  });

  describe('row tier', () => {
    const C = ROLY_FIELDS.catalog;
    const shape = ROLY_SHAPES.catalogRow;
    const good = (n: number) => ({
      [C.modelCode]: 'CA6424',
      [C.sku]: `CA64240${n}01`,
      [C.weight]: '0.150',
      [C.color]: 'WHITE',
    });

    it('keeps good rows and skips a row without a required field, with an issue', () => {
      const s = sink();
      const rows = [
        good(1),
        { [C.modelCode]: 'CA6424', [C.weight]: SECRET_VALUE },
        good(2),
      ];
      const out = checkRows(WHERE, shape, rows, s.ctx, C.sku);
      expect(out.map((r) => r[C.sku])).toEqual(['CA64240101', 'CA64240201']);
      expect(s.issues).toHaveLength(1);
      expect(s.issues[0]).toMatchObject({ level: 'ERROR', code: 'ROW_SHAPE' });
      expect(s.issues[0].message).toBe(
        'GET catalog: catalog.item[1].itemcode expected string, got missing',
      );
      expect(JSON.stringify([s.issues, s.observations])).not.toContain(
        SECRET_VALUE,
      );
    });

    it('skips a row whose key code is null or mistyped and a row that is no object', () => {
      const s = sink();
      const out = checkRows(
        WHERE,
        shape,
        [
          { ...good(1), [C.sku]: null },
          { ...good(1), [C.modelCode]: 6424 },
          'text',
          null,
          good(2),
        ],
        s.ctx,
        C.sku,
      );
      expect(out).toHaveLength(1);
      expect(s.issues.map((i) => i.message)).toEqual([
        'GET catalog: catalog.item[0].itemcode expected string, got null',
        'GET catalog: catalog.item[1].modelcode expected string, got number',
        'GET catalog: catalog.item[2] expected object, got string',
        'GET catalog: catalog.item[3] expected object, got null',
      ]);
    });

    it('keeps a row whose optional field has a wrong type, without that field', () => {
      const s = sink();
      const out = checkRows(
        WHERE,
        shape,
        [{ ...good(1), [C.weight]: 0.15, [C.colorData]: 'FFFFFF' }],
        s.ctx,
        C.sku,
      );
      expect(out).toHaveLength(1);
      expect(C.weight in out[0]).toBe(false);
      expect(C.colorData in out[0]).toBe(false);
      expect(s.issues).toHaveLength(0);
      const mismatches = s.observations.filter(
        (o) => o.kind === 'row_mismatch',
      );
      expect(mismatches).toEqual([
        {
          kind: 'row_mismatch',
          group: 'variants',
          skipped: false,
          mismatch: {
            where: WHERE,
            path: 'catalog.item[0].weight',
            expected: 'string|null',
            actual: 'number',
          },
        },
        {
          kind: 'row_mismatch',
          group: 'variants',
          skipped: false,
          mismatch: {
            where: WHERE,
            path: 'catalog.item[0].colordata',
            expected: 'object|null',
            actual: 'string',
          },
        },
      ]);
    });

    it('is fatal above 2% bad rows when at least 5 are bad', () => {
      const bad = { [C.modelCode]: 'CA6424' };
      const rowsOf = (goodN: number, badN: number) => [
        ...Array.from({ length: goodN }, (_x, i) => good(i)),
        ...Array.from({ length: badN }, () => bad),
      ];
      // 4 bad rows among good ones: not fatal, whatever the share.
      expect(() =>
        checkRows(WHERE, shape, rowsOf(1, 4), sink().ctx),
      ).not.toThrow();
      // But an answer where NO row fits is fatal even when it is small.
      for (const n of [1, 4]) {
        try {
          checkRows(WHERE, shape, rowsOf(0, n), sink().ctx);
          throw new Error('expected a shape error');
        } catch (e) {
          expect(e).toBeInstanceOf(SupplierShapeError);
          expect((e as SupplierShapeError).detail).toMatchObject({
            expected: 'at least one row that fits',
            actual: `${n} of ${n} rows`,
          });
        }
      }
      // An empty answer is not a shape error of the rows.
      expect(() => checkRows(WHERE, shape, [], sink().ctx)).not.toThrow();
      // 5 of 250 = 2%: at the limit, not above it.
      expect(() =>
        checkRows(WHERE, shape, rowsOf(245, 5), sink().ctx),
      ).not.toThrow();
      // 5 of 100 = 5%.
      const s = sink();
      try {
        checkRows(WHERE, shape, rowsOf(95, 5), s.ctx);
        throw new Error('expected a shape error');
      } catch (e) {
        expect(e).toBeInstanceOf(SupplierShapeError);
        expect((e as SupplierShapeError).detail.actual).toBe('5 of 100 rows');
      }
      // The row issues were still handed over before the run failed.
      expect(s.issues).toHaveLength(5);
    });

    it('reports unknown fields once per field with count and types, never as an error', () => {
      const s = sink();
      const out = checkRows(
        WHERE,
        shape,
        [
          { ...good(1), videourl: 5, constructor: null },
          { ...good(2), videourl: '10' },
        ],
        s.ctx,
      );
      expect(out[0].videourl).toBe(5);
      expect(s.issues).toHaveLength(0);
      const fields = s.observations.filter((o) => o.kind === 'field');
      expect(fields.find((f) => f.field === 'videourl')).toEqual({
        kind: 'field',
        level: 'catalog.item[]',
        field: 'videourl',
        known: false,
        count: 2,
        types: ['number', 'string'],
      });
      // A key named like an Object.prototype member is an unknown field.
      expect(fields.find((f) => f.field === 'constructor')).toMatchObject({
        known: false,
      });
      expect(fields.find((f) => f.field === C.sku)).toMatchObject({
        known: true,
        count: 2,
      });
    });

    it('lists the optional fields of the level, so absent ones can be reported', () => {
      const s = sink();
      checkRows(WHERE, shape, [good(1)], s.ctx);
      const level = s.observations.find((o) => o.kind === 'level');
      expect(level).toMatchObject({ level: 'catalog.item[]', rows: 1 });
      const expected = (level as { expected: string[] }).expected;
      expect(expected).toContain('eancode');
      expect(expected).toContain('uncatalog');
      expect(expected).not.toContain(C.sku);
      expect(expected).not.toContain(C.modelCode);
    });

    it('emits nothing until finish, so a retried call leaves no trace', () => {
      const s = sink();
      const checker = new RowChecker(ROLY_CALLS.stock.key, ROLY_SHAPES.stock);
      checker.check({}, 0);
      checker.check({ sku: 'A' }, 1);
      expect(s.issues).toHaveLength(0);
      expect(s.observations).toHaveLength(0);
      checker.finish(s.ctx);
      expect(s.issues).toHaveLength(1);
    });
  });

  describe('the table itself', () => {
    it('marks exactly the key codes as required', () => {
      const required = (shape: LevelShape) =>
        Object.entries(shape.fields)
          .filter(([, r]) => r.required)
          .map(([n]) => n)
          .sort();
      expect(required(ROLY_SHAPES.catalogRow)).toEqual([
        'itemcode',
        'modelcode',
      ]);
      expect(required(ROLY_SHAPES.colorData)).toEqual([]);
      expect(required(ROLY_SHAPES.rowCategory)).toEqual([]);
      expect(required(ROLY_SHAPES.tree)).toEqual(['id']);
      expect(required(ROLY_SHAPES.price)).toEqual(['productcode']);
      expect(required(ROLY_SHAPES.stock)).toEqual(['sku']);
      expect(ROLY_ENVELOPES).toEqual({
        catalog: { arrayKey: 'item' },
        price: { arrayKey: 'pricelist' },
        stock: { arrayKey: 'stock' },
      });
    });
  });
});
