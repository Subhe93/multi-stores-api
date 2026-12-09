import { checkEnvelope, checkRows, RowChecker } from '../shape-check';
import type { ConnectorIssue, ShapeObservation } from '../supplier-connector';
import { SupplierShapeError } from '../supplier-errors';
import { ROLY_ENVELOPES, ROLY_FIELDS, ROLY_SHAPES } from './roly.shapes';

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

describe('Roly shape table', () => {
  describe('envelope tier (fatal)', () => {
    it('accepts the declared arrays', () => {
      const out = checkEnvelope(
        'POST model',
        { models: [], products: [1], categories: [], extra: 1 },
        Object.values(ROLY_ENVELOPES.details),
      );
      expect(Object.keys(out)).toEqual(['models', 'products', 'categories']);
    });

    it.each([
      ['an array root', [1, 2], '$', 'array'],
      ['a string root', 'x', '$', 'string'],
      ['null', null, '$', 'null'],
    ])('fails on %s', (_n, body, path, actual) => {
      try {
        checkEnvelope('POST model', body, ['models']);
        throw new Error('expected a shape error');
      } catch (e) {
        expect(e).toBeInstanceOf(SupplierShapeError);
        const err = e as SupplierShapeError;
        expect(err.code).toBe('SUPPLIER_SHAPE_MISMATCH');
        expect(err.retryable).toBe(false);
        expect(err.detail).toMatchObject({
          where: 'POST model',
          path,
          expected: 'object',
          actual,
        });
      }
    });

    it('fails when a declared key is missing or not an array, naming path, types and keys', () => {
      try {
        checkEnvelope(
          'POST model',
          {
            models: [],
            categories: [],
            secret: SECRET_VALUE,
            [SECRET_VALUE]: 1,
          },
          ['models', 'products', 'categories'],
        );
        throw new Error('expected a shape error');
      } catch (e) {
        const err = e as SupplierShapeError;
        expect(err.detail).toMatchObject({
          path: '$.products',
          expected: 'array',
          actual: 'missing',
        });
        expect(err.detail.keys_found).toContain('models');
        expect(err.safeMessage).toContain(
          '$.products expected array, got missing',
        );
      }
      expect(() =>
        checkEnvelope('GET model', { data: { rows: [] } }, ['data']),
      ).toThrow(/\$\.data expected array, got object/);
    });

    it('never puts a value into the message', () => {
      try {
        checkEnvelope('POST model', { models: SECRET_VALUE }, ['models']);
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
    const V = ROLY_FIELDS.variant;
    const good = (n: number) => ({
      [V.modelCode]: 'M1',
      [V.sku]: `M1-${n}`,
      [V.price]: 3.5,
      [V.color]: 'WHITE',
    });

    it('keeps good rows and skips a row without a required field, with an issue', () => {
      const s = sink();
      const rows = [
        good(1),
        { [V.modelCode]: 'M1', [V.price]: SECRET_VALUE },
        good(2),
      ];
      const out = checkRows(
        'POST model',
        ROLY_SHAPES.variant,
        rows,
        s.ctx,
        V.sku,
      );
      expect(out.map((r) => r[V.sku])).toEqual(['M1-1', 'M1-2']);
      expect(s.issues).toHaveLength(1);
      expect(s.issues[0]).toMatchObject({ level: 'ERROR', code: 'ROW_SHAPE' });
      expect(s.issues[0].message).toBe(
        'POST model: products[1].CHILD_SKU expected string|number, got missing',
      );
      expect(JSON.stringify([s.issues, s.observations])).not.toContain(
        SECRET_VALUE,
      );
    });

    it('skips a row whose required field has a wrong type and a row that is no object', () => {
      const s = sink();
      const out = checkRows(
        'POST model',
        ROLY_SHAPES.variant,
        [{ ...good(1), [V.sku]: { nested: true } }, 'text', null, good(2)],
        s.ctx,
        V.sku,
      );
      expect(out).toHaveLength(1);
      expect(s.issues.map((i) => i.message)).toEqual([
        'POST model: products[0].CHILD_SKU expected string|number, got object',
        'POST model: products[1] expected object, got string',
        'POST model: products[2] expected object, got null',
      ]);
    });

    it('keeps a row whose optional field has a wrong type, without that field', () => {
      const s = sink();
      const out = checkRows(
        'POST model',
        ROLY_SHAPES.variant,
        [{ ...good(1), [V.price]: { amount: 3 } }],
        s.ctx,
        V.sku,
      );
      expect(out).toHaveLength(1);
      expect(V.price in out[0]).toBe(false);
      expect(s.issues).toHaveLength(0);
      const mismatch = s.observations.find((o) => o.kind === 'row_mismatch');
      expect(mismatch).toMatchObject({
        group: 'variants',
        skipped: false,
        mismatch: {
          where: 'POST model',
          path: 'products[0].PRICE',
          expected: 'string|number|null',
          actual: 'object',
        },
      });
    });

    it('is fatal above 2% bad rows when at least 5 are bad', () => {
      const bad = { [V.modelCode]: 'M1' };
      const rowsOf = (goodN: number, badN: number) => [
        ...Array.from({ length: goodN }, (_x, i) => good(i)),
        ...Array.from({ length: badN }, () => bad),
      ];
      // 4 bad rows among good ones: not fatal, whatever the share.
      expect(() =>
        checkRows('POST model', ROLY_SHAPES.variant, rowsOf(1, 4), sink().ctx),
      ).not.toThrow();
      // But an answer where NO row fits is fatal even when it is small.
      for (const n of [1, 4]) {
        try {
          checkRows(
            'POST model',
            ROLY_SHAPES.variant,
            rowsOf(0, n),
            sink().ctx,
          );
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
      expect(() =>
        checkRows('POST model', ROLY_SHAPES.variant, [], sink().ctx),
      ).not.toThrow();
      // 5 of 250 = 2%: at the limit, not above it.
      expect(() =>
        checkRows(
          'POST model',
          ROLY_SHAPES.variant,
          rowsOf(245, 5),
          sink().ctx,
        ),
      ).not.toThrow();
      // 5 of 100 = 5%.
      const s = sink();
      try {
        checkRows('POST model', ROLY_SHAPES.variant, rowsOf(95, 5), s.ctx);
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
        'POST model',
        ROLY_SHAPES.variant,
        [
          { ...good(1), UNITS_PACK: 5, VIDEO: null },
          { ...good(2), UNITS_PACK: '10' },
        ],
        s.ctx,
      );
      expect(out[0].UNITS_PACK).toBe(5);
      expect(s.issues).toHaveLength(0);
      const fields = s.observations.filter((o) => o.kind === 'field');
      expect(fields.find((f) => f.field === 'UNITS_PACK')).toEqual({
        kind: 'field',
        level: 'products[]',
        field: 'UNITS_PACK',
        known: false,
        count: 2,
        types: ['number', 'string'],
      });
      expect(fields.find((f) => f.field === V.sku)).toMatchObject({
        known: true,
        count: 2,
      });
    });

    it('lists the optional fields of the level, so absent ones can be reported', () => {
      const s = sink();
      checkRows('POST model', ROLY_SHAPES.variant, [good(1)], s.ctx);
      const level = s.observations.find((o) => o.kind === 'level');
      expect(level).toMatchObject({ level: 'products[]', rows: 1 });
      const expected = (level as { expected: string[] }).expected;
      expect(expected).toContain('EAN');
      expect(expected).not.toContain(V.sku);
      expect(expected).not.toContain(V.modelCode);
    });

    it('emits nothing until finish, so a retried call leaves no trace', () => {
      const s = sink();
      const checker = new RowChecker('GET model', ROLY_SHAPES.listRow);
      checker.check({}, 0);
      checker.check({ CODE: 'A' }, 1);
      expect(s.issues).toHaveLength(0);
      expect(s.observations).toHaveLength(0);
      checker.finish(s.ctx);
      expect(s.issues).toHaveLength(1);
    });
  });

  describe('the table itself', () => {
    it('marks exactly the documented fields as required', () => {
      const required = (shape: {
        fields: Record<string, { required?: boolean }>;
      }) =>
        Object.entries(shape.fields)
          .filter(([, r]) => r.required)
          .map(([n]) => n)
          .sort();
      expect(required(ROLY_SHAPES.listRow)).toEqual(['CODE']);
      expect(required(ROLY_SHAPES.model)).toEqual(['SKU']);
      expect(required(ROLY_SHAPES.variant)).toEqual([
        'CHILD_SKU',
        'PARENT_SKU',
      ]);
      expect(required(ROLY_SHAPES.categoryLink)).toEqual(['ID']);
      expect(required(ROLY_SHAPES.category)).toEqual(['ID']);
      expect(required(ROLY_SHAPES.stock)).toEqual(['PRODUCT']);
    });

    it('knows the field names the plugin reads', () => {
      expect(Object.keys(ROLY_SHAPES.model.fields).sort()).toEqual(
        [
          'SKU',
          'TITLE',
          'DESCRIPTION',
          'COMPOSITION',
          'OBSERVATIONS',
          'GENDER',
          'FAMILY',
          'IMAGES',
          'MEASURE_IMAGES',
          'LASTMODIFIED',
        ].sort(),
      );
      expect(Object.keys(ROLY_SHAPES.variant.fields).sort()).toEqual(
        [
          'PARENT_SKU',
          'CHILD_SKU',
          'TITLE',
          'PRICE',
          'COLOR',
          'COLORCODE',
          'COLORHEX',
          'COLORCOMPHEX',
          'SIZE',
          'SIZECODE',
          'EAN',
          'IMAGE',
          'WEIGHT',
          'BOX',
          'SHOP_ORIGINAL',
          'LENGTH',
          'HEIGHT',
          'WIDTH',
          'MEASURES',
        ].sort(),
      );
      expect(Object.keys(ROLY_SHAPES.categoryLink.fields).sort()).toEqual(
        ['MODEL', 'ID', 'CATEGORY', 'PARENT_ID', 'PARENT_CATEGORY'].sort(),
      );
      expect(ROLY_ENVELOPES).toEqual({
        modelList: { arrayKey: 'data' },
        details: {
          models: 'models',
          variants: 'products',
          categories: 'categories',
        },
        categories: { arrayKey: 'data' },
        stock: { arrayKey: 'products' },
      });
    });
  });
});
