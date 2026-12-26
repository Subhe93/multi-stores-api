import {
  EMBED_MAX_TEXTS,
  EMBED_MAX_TEXT_CHARS,
  LineDecoder,
  MAX_LINE_BYTES,
  decodeVectors,
  encodeMessage,
  encodeVectors,
  parseRequest,
  quantizeVector,
} from './embedder-protocol';

describe('embedder protocol: framing', () => {
  it('one message per line', () => {
    expect(encodeMessage({ id: 1, op: 'stats' })).toBe(
      '{"id":1,"op":"stats"}\n',
    );
  });

  it('reads messages from chunks that split and merge lines', () => {
    const decoder = new LineDecoder();
    const wire =
      encodeMessage({ id: 1, a: 'x' }) +
      encodeMessage({ id: 2, a: 'åäö → مرحبا' }) +
      encodeMessage({ id: 3 });
    const bytes = Buffer.from(wire, 'utf8');
    const out: unknown[] = [];
    // Cut in the middle of the first line and in the middle of the third.
    out.push(...decoder.push(bytes.subarray(0, 7)));
    expect(out).toEqual([]);
    out.push(...decoder.push(bytes.subarray(7, bytes.length - 3).toString()));
    out.push(...decoder.push(bytes.subarray(bytes.length - 3).toString()));
    expect(out).toEqual([
      { id: 1, a: 'x' },
      { id: 2, a: 'åäö → مرحبا' },
      { id: 3 },
    ]);
  });

  it('skips a line that is not JSON and blank lines', () => {
    const decoder = new LineDecoder();
    expect(decoder.push('not json\n\n{"id":5}\n')).toEqual([{ id: 5 }]);
  });

  it('gives up on a line without end', () => {
    const decoder = new LineDecoder();
    expect(decoder.push('x'.repeat(MAX_LINE_BYTES + 1))).toEqual([]);
    expect(decoder.overflow).toBe(true);
    expect(decoder.push('{"id":1}\n')).toEqual([]);
  });
});

describe('embedder protocol: requests', () => {
  it('accepts the four operations', () => {
    expect(
      parseRequest({ id: 1, op: 'hello', proto: 1, model_key: 'm' }),
    ).toEqual({
      ok: true,
      request: { id: 1, op: 'hello', proto: 1, model_key: 'm' },
    });
    expect(parseRequest({ id: 2, op: 'stats' }).ok).toBe(true);
    expect(parseRequest({ id: 3, op: 'shutdown' }).ok).toBe(true);
    expect(
      parseRequest({ id: 4, op: 'embed', kind: 'query', texts: ['a'] }),
    ).toEqual({
      ok: true,
      request: { id: 4, op: 'embed', kind: 'query', texts: ['a'] },
    });
  });

  it('cuts every text to the cap', () => {
    const parsed = parseRequest({
      id: 1,
      op: 'embed',
      kind: 'passage',
      texts: ['x'.repeat(EMBED_MAX_TEXT_CHARS + 50)],
    });
    expect(parsed.ok && parsed.request.op === 'embed').toBe(true);
    if (parsed.ok && parsed.request.op === 'embed') {
      expect(parsed.request.texts[0]).toHaveLength(EMBED_MAX_TEXT_CHARS);
    }
  });

  it('refuses bad requests and keeps the id for the answer', () => {
    const bad = (raw: unknown) => {
      const parsed = parseRequest(raw);
      expect(parsed.ok).toBe(false);
      return parsed;
    };
    bad(null);
    bad([]);
    bad({ op: 'stats' });
    bad({ id: -1, op: 'stats' });
    expect(bad({ id: 9, op: 'nope' })).toMatchObject({ id: 9 });
    bad({ id: 1, op: 'hello' });
    bad({ id: 1, op: 'embed', kind: 'other', texts: ['a'] });
    bad({ id: 1, op: 'embed', kind: 'query', texts: [] });
    bad({ id: 1, op: 'embed', kind: 'query', texts: 'a' });
    bad({ id: 1, op: 'embed', kind: 'query', texts: [1] });
    bad({
      id: 1,
      op: 'embed',
      kind: 'query',
      texts: new Array(EMBED_MAX_TEXTS + 1).fill('a'),
    });
  });
});

describe('embedder protocol: vectors', () => {
  it('quantises to signed bytes with the largest component at 127', () => {
    const q = quantizeVector([0.1, -0.2, 0.05, 0]);
    expect([...q]).toEqual([64, -127, 32, 0]);
    expect([...quantizeVector([0, 0, 0])]).toEqual([0, 0, 0]);
    expect([...quantizeVector([Number.NaN, 1])]).toEqual([0, 0]);
  });

  it('keeps the direction (cosine with the float vector above 0.999)', () => {
    const v = Float32Array.from(
      { length: 384 },
      (_, i) => Math.sin(i * 1.7) * 0.09,
    );
    const q = quantizeVector(v);
    let dot = 0;
    let a = 0;
    let b = 0;
    for (let k = 0; k < v.length; k++) {
      dot += v[k] * q[k];
      a += v[k] * v[k];
      b += q[k] * q[k];
    }
    expect(dot / Math.sqrt(a * b)).toBeGreaterThan(0.999);
  });

  it('round-trips rows through base64', () => {
    const rows = [Int8Array.from([1, -2, 127]), Int8Array.from([-127, 0, 5])];
    const back = decodeVectors(encodeVectors(rows), 2, 3);
    expect(back.map((r) => [...r])).toEqual([
      [1, -2, 127],
      [-127, 0, 5],
    ]);
    expect(() => decodeVectors(encodeVectors(rows), 3, 3)).toThrow(
      /expected 9/,
    );
    expect(encodeVectors([])).toBe('');
  });
});
