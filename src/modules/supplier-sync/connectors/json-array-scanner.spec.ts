import { JsonArrayScanner } from './json-array-scanner';

function scan(json: string, key: string, chunk: number) {
  const rows: unknown[] = [];
  const scanner = new JsonArrayScanner(key, (text) => {
    rows.push(JSON.parse(text));
  });
  const buf = Buffer.from(json, 'utf8');
  for (let i = 0; i < buf.length; i += chunk) {
    scanner.write(buf.subarray(i, i + chunk));
  }
  return { rows, result: scanner.end() };
}

const DOC = {
  meta: {
    total: 3,
    note: 'a "quoted" ] } , text',
    nested: [[1, 2], { a: [3] }],
  },
  data: [
    { CODE: 'A1', TITLE: 'brace } bracket ] comma , quote \\" backslash \\\\' },
    {
      CODE: 'B2',
      TITLE: 'unicode åäö ✓ 😀 é',
      deep: { list: [{ x: 1 }, [2, 3]] },
    },
    { CODE: 'C3', TITLE: '' },
    42,
    'text, with ] and }',
    null,
    [1, [2, [3]]],
  ],
  after: [{ CODE: 'not this one' }],
};

describe('JsonArrayScanner', () => {
  const json = JSON.stringify(DOC);
  const pretty = JSON.stringify(DOC, null, 2);

  it.each([1, 2, 3, 7, 16, 64, 100000])(
    'hands every element of the keyed array over, chunk size %i',
    (chunk) => {
      for (const text of [json, pretty]) {
        const { rows, result } = scan(text, 'data', chunk);
        expect(rows).toEqual(DOC.data);
        expect(result).toEqual({
          rootType: 'object',
          keys: ['meta', 'data', 'after'],
          found: true,
          foundType: 'array',
          count: DOC.data.length,
          complete: true,
        });
      }
    },
  );

  it('splits multi-byte characters across chunks correctly', () => {
    const { rows } = scan(json, 'data', 1);
    expect((rows[1] as { TITLE: string }).TITLE).toBe('unicode åäö ✓ 😀 é');
  });

  it('reports a missing key with the keys it found', () => {
    const { rows, result } = scan(json, 'models', 5);
    expect(rows).toEqual([]);
    expect(result.found).toBe(false);
    expect(result.keys).toEqual(['meta', 'data', 'after']);
    expect(result.complete).toBe(true);
  });

  it('ignores a key of the same name below the top level', () => {
    const doc = JSON.stringify({ wrap: { data: [1, 2] }, other: 1 });
    const { rows, result } = scan(doc, 'data', 3);
    expect(rows).toEqual([]);
    expect(result.found).toBe(false);
  });

  it('reports the type when the key is not an array', () => {
    for (const [value, type] of [
      ['{"a":[1]}', 'object'],
      ['"x"', 'string'],
      ['12', 'number'],
      ['null', 'null'],
      ['true', 'boolean'],
    ]) {
      const { rows, result } = scan(`{"data":${value},"z":1}`, 'data', 2);
      expect(rows).toEqual([]);
      expect(result.found).toBe(true);
      expect(result.foundType).toBe(type);
      expect(result.keys).toEqual(['data', 'z']);
    }
  });

  it('handles an empty array and a root array', () => {
    const empty = scan('{"data":[ ]}', 'data', 1);
    expect(empty.result.count).toBe(0);
    expect(empty.result.foundType).toBe('array');
    const root = scan('[{"data":[1]}]', 'data', 2);
    expect(root.result.rootType).toBe('array');
    expect(root.result.found).toBe(false);
    expect(root.result.complete).toBe(true);
  });

  it('marks a truncated body as incomplete', () => {
    for (const cut of [10, json.indexOf('B2'), json.length - 1]) {
      const { result } = scan(json.slice(0, cut), 'data', 9);
      expect(result.complete).toBe(false);
    }
  });

  it('marks a body that is not JSON (an HTML page) as not an object', () => {
    const { result } = scan('<html><body>error</body></html>', 'data', 4);
    expect(['object', 'array']).not.toContain(result.rootType);
    expect(result.found).toBe(false);
  });

  it('refuses one element larger than the bound', () => {
    const scanner = new JsonArrayScanner('data', () => undefined, 50);
    expect(() =>
      scanner.write(`{"data":[{"x":"${'y'.repeat(200)}"}]}`),
    ).toThrow(/SUPPLIER_TOO_LARGE/);
    // Not a network error, so the budget does not try the same answer again.
    try {
      new JsonArrayScanner('data', () => undefined, 50).write(
        `{"data":[{"x":"${'y'.repeat(200)}"}]}`,
      );
    } catch (e) {
      expect((e as { retryable?: boolean }).retryable).toBe(false);
    }
  });

  it('reads a document that starts with a byte order mark', () => {
    const { rows, result } = scan('\uFEFF{"data":[1,2]}', 'data', 3);
    expect(rows).toEqual([1, 2]);
    expect(result).toMatchObject({ rootType: 'object', complete: true });
  });

  it('decodes an escaped key name', () => {
    const { rows } = scan('{"da\\u0074a":[7]}', 'data', 1);
    expect(rows).toEqual([7]);
  });
});
