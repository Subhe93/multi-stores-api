// Wire format between the API (embedder-client.service.ts) and the embedder
// daemon (embedder.main.ts): newline-delimited JSON over a local socket, one
// message per line, answers matched by `id`. Pure functions only.

export const EMBEDDER_PROTO = 1;
/** Texts per embed request. */
export const EMBED_MAX_TEXTS = 16;
/** Characters of a text that are embedded (the rest is cut). */
export const EMBED_MAX_TEXT_CHARS = 1000;
/** A line longer than this is a broken peer: the connection is dropped. */
export const MAX_LINE_BYTES = 256 * 1024;

export type EmbedKind = 'query' | 'passage';
export type EmbedderErrorCode =
  | 'MODEL_MISSING'
  | 'RUNTIME_MISSING'
  | 'BAD_REQUEST'
  | 'INTERNAL';

export type EmbedderRequest =
  | { id: number; op: 'hello'; proto: number; model_key: string }
  | { id: number; op: 'embed'; kind: EmbedKind; texts: string[] }
  | { id: number; op: 'stats' }
  | { id: number; op: 'shutdown' };

export interface EmbedderStats {
  pid: number;
  rss_mb: number;
  /** The model is in memory. */
  loaded: boolean;
  /** Time the model load took, or null before it. */
  load_ms: number | null;
  /** Embed requests answered since start. */
  jobs: number;
  uptime_ms: number;
}

export type EmbedderResponse =
  | { id: number; ok: true; proto: number; model_key: string; dims: number }
  | { id: number; ok: true; vectors: string }
  | { id: number; ok: true; stats: EmbedderStats }
  | { id: number; ok: true }
  | { id: number; ok: false; code: EmbedderErrorCode; message: string };

/** Sent to every connection right before a deliberate exit. */
export interface EmbedderBye {
  event: 'bye';
  reason: 'idle' | 'rss' | 'pause' | 'shutdown' | 'unavailable';
}

export function encodeMessage(message: object): string {
  return `${JSON.stringify(message)}\n`;
}

/**
 * Splits a byte stream into JSON messages. Chunks may cut a line anywhere
 * and may hold several lines. A line that is not JSON is skipped; `overflow`
 * turns true (and stays) when a line passes MAX_LINE_BYTES.
 */
export class LineDecoder {
  private buffer = '';
  overflow = false;

  push(chunk: string | Buffer): unknown[] {
    if (this.overflow) return [];
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const out: unknown[] = [];
    for (;;) {
      const end = this.buffer.indexOf('\n');
      if (end < 0) break;
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // Not a message; the peer's next line may be one.
      }
    }
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.overflow = true;
      this.buffer = '';
    }
    return out;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * A request as the daemon accepts it, or the reason it is refused. Texts are
 * cut to EMBED_MAX_TEXT_CHARS here, so nothing longer reaches the model.
 */
export function parseRequest(
  raw: unknown,
):
  | { ok: true; request: EmbedderRequest }
  | { ok: false; id: number; message: string } {
  if (!isRecord(raw)) return { ok: false, id: 0, message: 'not an object' };
  const id = typeof raw.id === 'number' && Number.isFinite(raw.id) ? raw.id : 0;
  const bad = (message: string) => ({ ok: false as const, id, message });
  if (id <= 0) return bad('id must be a positive number');
  switch (raw.op) {
    case 'hello':
      if (typeof raw.proto !== 'number' || typeof raw.model_key !== 'string') {
        return bad('hello needs proto and model_key');
      }
      return {
        ok: true,
        request: {
          id,
          op: 'hello',
          proto: raw.proto,
          model_key: raw.model_key,
        },
      };
    case 'stats':
      return { ok: true, request: { id, op: 'stats' } };
    case 'shutdown':
      return { ok: true, request: { id, op: 'shutdown' } };
    case 'embed': {
      if (raw.kind !== 'query' && raw.kind !== 'passage') {
        return bad('kind must be query or passage');
      }
      const texts = raw.texts;
      if (!Array.isArray(texts) || !texts.length) return bad('texts is empty');
      if (texts.length > EMBED_MAX_TEXTS) return bad('too many texts');
      if (!texts.every((t): t is string => typeof t === 'string')) {
        return bad('texts must be strings');
      }
      return {
        ok: true,
        request: {
          id,
          op: 'embed',
          kind: raw.kind,
          texts: texts.map((t) => t.slice(0, EMBED_MAX_TEXT_CHARS)),
        },
      };
    }
    default:
      return bad('unknown op');
  }
}

/**
 * A float vector as signed bytes: scaled so its largest component is +-127
 * (the direction is kept, the length is not; the reader divides by the norm
 * of the bytes). A zero vector stays zero, and a vector with a component
 * that is not a number becomes zero.
 */
export function quantizeVector(vector: ArrayLike<number>): Int8Array {
  const out = new Int8Array(vector.length);
  let max = 0;
  for (let k = 0; k < vector.length; k++) {
    const a = Math.abs(vector[k]);
    // A broken component breaks the whole vector: zero, which never matches.
    if (!Number.isFinite(a)) return out;
    if (a > max) max = a;
  }
  if (!(max > 0)) return out;
  const scale = 127 / max;
  for (let k = 0; k < vector.length; k++) {
    const v = Math.round(vector[k] * scale);
    out[k] = v > 127 ? 127 : v < -127 ? -127 : v;
  }
  return out;
}

/** `vectors` of an embed answer: the rows one after the other, base64. */
export function encodeVectors(rows: readonly Int8Array[]): string {
  const dims = rows[0]?.length ?? 0;
  const all = new Int8Array(rows.length * dims);
  rows.forEach((row, i) => all.set(row, i * dims));
  return Buffer.from(all.buffer, all.byteOffset, all.byteLength).toString(
    'base64',
  );
}

/** The rows of an embed answer; throws when the size is not count * dims. */
export function decodeVectors(
  base64: string,
  count: number,
  dims: number,
): Int8Array[] {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length !== count * dims) {
    throw new Error(
      `embedder answered ${bytes.length} bytes, expected ${count * dims}`,
    );
  }
  const out: Int8Array[] = [];
  for (let i = 0; i < count; i++) {
    const row = new Int8Array(dims);
    for (let k = 0; k < dims; k++) row[k] = bytes.readInt8(i * dims + k);
    out.push(row);
  }
  return out;
}
