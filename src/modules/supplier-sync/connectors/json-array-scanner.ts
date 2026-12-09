import { StringDecoder } from 'string_decoder';
import { SupplierError } from './supplier-errors';

/**
 * Reads a JSON document chunk by chunk and hands the text of every element
 * of ONE top-level array (`{"<key>": [ ... ]}`) to a callback, one element
 * at a time. The document is never held in memory as a whole (plan section
 * 11: the supplier model list must not be one large in-memory response).
 * No dependency: a small state machine over strings, depth and escapes.
 */

export interface ScanResult {
  /** JSON type of the document root: 'object', 'array', 'string', ... */
  rootType: string | null;
  /** Top-level key names, in order (root object only). */
  keys: string[];
  /** The key was seen at the top level. */
  found: boolean;
  /** JSON type of the key's value ('array' when it was scanned). */
  foundType: string | null;
  /** Elements handed to the callback. */
  count: number;
  /** The document ended where a document can end. */
  complete: boolean;
}

function typeOfFirstChar(ch: string): string {
  if (ch === '{') return 'object';
  if (ch === '[') return 'array';
  if (ch === '"') return 'string';
  if (ch === 't' || ch === 'f') return 'boolean';
  if (ch === 'n') return 'null';
  return 'number';
}

const isWs = (ch: string) =>
  ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';

export class JsonArrayScanner {
  private readonly decoder = new StringDecoder('utf8');
  private depth = 0;
  private inString = false;
  private escaped = false;
  private rootType: string | null = null;
  private readonly keys: string[] = [];
  // Top-level object bookkeeping.
  private expectKey = false;
  private readingKey = false;
  private keyRaw = '';
  private pendingKey: string | null = null;
  private afterColon = false;
  // Target array bookkeeping.
  private inTarget = false;
  private found = false;
  private foundType: string | null = null;
  private count = 0;
  private parts: string[] = [];
  private capturing = false;
  private elementChars = 0;
  private ended = false;

  constructor(
    private readonly key: string,
    private readonly onElement: (text: string, index: number) => void,
    /** Upper bound of one element's text; larger is a malformed answer. */
    private readonly maxElementChars = 4 * 1024 * 1024,
  ) {}

  write(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (text) this.scan(text);
  }

  end(): ScanResult {
    if (!this.ended) {
      this.ended = true;
      const rest = this.decoder.end();
      if (rest) this.scan(rest);
    }
    return {
      rootType: this.rootType,
      keys: [...this.keys],
      found: this.found,
      foundType: this.foundType,
      count: this.count,
      complete:
        this.rootType !== null &&
        this.depth === 0 &&
        !this.inString &&
        (this.rootType === 'object' || this.rootType === 'array'),
    };
  }

  private emit(): void {
    const text = this.parts.join('');
    this.parts = [];
    this.capturing = false;
    this.elementChars = 0;
    if (text.trim() === '') return;
    this.onElement(text, this.count);
    this.count += 1;
  }

  private scan(text: string): void {
    // Start of the current element's slice inside `text` (-1: not capturing).
    let from = this.capturing ? 0 : -1;
    const flush = (to: number) => {
      if (from < 0) return;
      const piece = text.slice(from, to);
      this.elementChars += piece.length;
      if (this.elementChars > this.maxElementChars) {
        // Not a network error: the same answer would come back, so it is
        // not retried.
        throw new SupplierError(
          'SUPPLIER_TOO_LARGE',
          'one element of the answer is larger than the scanner allows',
        );
      }
      this.parts.push(piece);
      from = -1;
    };

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];

      if (this.inString) {
        if (this.readingKey && !(ch === '"' && !this.escaped)) {
          this.keyRaw += ch;
        }
        if (this.escaped) this.escaped = false;
        else if (ch === '\\') this.escaped = true;
        else if (ch === '"') {
          this.inString = false;
          if (this.readingKey) {
            this.readingKey = false;
            let name = this.keyRaw;
            try {
              name = JSON.parse(`"${this.keyRaw}"`) as string;
            } catch {
              // Keep the raw text: a key with a broken escape.
            }
            this.pendingKey = name;
            this.keys.push(name);
            this.keyRaw = '';
          }
        }
        continue;
      }

      if (this.rootType === null) {
        // A leading byte order mark is not part of the document.
        if (isWs(ch) || ch === '\uFEFF') continue;
        this.rootType = typeOfFirstChar(ch);
      }

      // Element boundaries of the target array (depth 2 = inside it).
      if (this.inTarget && this.depth === 2) {
        if (ch === ',' || ch === ']') {
          flush(i);
          this.emit();
          if (ch === ']') {
            this.inTarget = false;
            this.depth = 1;
          }
          continue;
        }
        if (!this.capturing) {
          if (isWs(ch)) continue;
          this.capturing = true;
          from = i;
        }
      }

      if (ch === '"') {
        this.inString = true;
        if (this.depth === 1 && this.rootType === 'object' && this.expectKey) {
          this.readingKey = true;
          this.expectKey = false;
          this.keyRaw = '';
        } else if (this.depth === 1 && this.afterColon) {
          this.noteValue('string');
        }
        continue;
      }
      if (ch === '{' || ch === '[') {
        if (this.depth === 1 && this.afterColon) {
          const type = ch === '[' ? 'array' : 'object';
          const isTarget = this.noteValue(type);
          if (isTarget && type === 'array') this.inTarget = true;
        }
        this.depth += 1;
        if (this.depth === 1 && ch === '{') this.expectKey = true;
        continue;
      }
      if (ch === '}' || ch === ']') {
        this.depth -= 1;
        continue;
      }
      if (this.depth === 1 && this.rootType === 'object') {
        if (ch === ':') {
          this.afterColon = true;
          continue;
        }
        if (ch === ',') {
          this.expectKey = true;
          continue;
        }
        if (this.afterColon && !isWs(ch)) this.noteValue(typeOfFirstChar(ch));
      }
    }
    // The element continues in the next chunk.
    // (`capturing` stays set, so the next chunk is captured from its start.)
    flush(text.length);
  }

  /** A top-level value starts. True when it belongs to the wanted key. */
  private noteValue(type: string): boolean {
    this.afterColon = false;
    const isTarget = this.pendingKey === this.key && !this.found;
    this.pendingKey = null;
    if (isTarget) {
      this.found = true;
      this.foundType = type;
    }
    return isTarget;
  }
}
