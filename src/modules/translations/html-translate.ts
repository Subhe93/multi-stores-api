/**
 * Tag-preserving HTML translation plan (M176, plan 2.8 / step 7).
 *
 * The machine translator only ever sees plain text. The HTML is cut into
 * tags (kept byte for byte) and text; each text run between two tags, and
 * each image `alt`, becomes one translation unit. Nothing else is sent, so
 * `src`, `class`, `data-poster`, `href`, sizes and the tag structure cannot
 * be changed by the provider, and whatever it returns is escaped before it
 * is put back, so it cannot add markup either.
 *
 * Input must be sanitizer output (`sanitizeCreatorHtml`): attribute values
 * there never hold a raw `<`, `>` or `"`, which is what lets a small
 * tokenizer be exact. Pure and side-effect free.
 */

/** Text inside these elements is kept verbatim (code samples, fallbacks). */
const VERBATIM_ELEMENTS = new Set([
  'code',
  'pre',
  'video',
  'iframe',
  'script',
  'style',
]);

/** Comment, tag, text run, or a stray `<`. */
const TOKEN_RE = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>|[^<]+|</g;
const TAG_NAME_RE = /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)/;
const IMG_ALT_RE = /^([\s\S]*?\salt=")([^"]*)("[\s\S]*)$/i;
/** At least one letter of any script: numbers and punctuation are not sent. */
const HAS_LETTER_RE = /\p{L}/u;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

/** Decodes the entities a sanitized document or a provider reply can hold. */
export function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, body: string) => {
    const b = body.toLowerCase();
    if (b.startsWith('#')) {
      const code = b.startsWith('#x')
        ? parseInt(b.slice(2), 16)
        : parseInt(b.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m;
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    return NAMED_ENTITIES[b] ?? m;
  });
}

/** Escapes text for an HTML text node, or for a double-quoted attribute. */
export function escapeHtmlText(s: string, attribute = false): string {
  let out = s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\u00a0/g, '&nbsp;');
  if (attribute) out = out.replace(/"/g, '&quot;');
  return out;
}

/** A translatable piece: decoded source text, and where it goes back. */
interface UnitPiece {
  text: string;
  attribute: boolean;
}

type Piece = string | UnitPiece;

export interface HtmlTranslationPlan {
  /** Distinct source texts to translate, in order of first appearance. */
  units: string[];
  /** Characters over all distinct units (what the provider is billed for). */
  chars: number;
  /**
   * The document with every unit replaced by `translate(text)`; a unit the
   * callback has no answer for (`undefined`) keeps its source text.
   */
  render(translate: (text: string) => string | undefined): string;
}

/** Splits sanitized HTML into verbatim markup and translatable text units. */
export function planHtmlTranslation(html: string): HtmlTranslationPlan {
  const pieces: Piece[] = [];
  const seen = new Set<string>();
  const units: string[] = [];
  const addUnit = (text: string, attribute: boolean) => {
    pieces.push({ text, attribute });
    if (!seen.has(text)) {
      seen.add(text);
      units.push(text);
    }
  };
  /** Open verbatim elements (a stack of names, innermost last). */
  const verbatim: string[] = [];

  for (const match of html.matchAll(TOKEN_RE)) {
    const token = match[0];
    if (token.startsWith('<') && token.length > 1) {
      const tag = TAG_NAME_RE.exec(token);
      if (!tag) {
        pieces.push(token); // a comment
        continue;
      }
      const closing = tag[1] === '/';
      const name = tag[2].toLowerCase();
      if (VERBATIM_ELEMENTS.has(name)) {
        if (closing) {
          const at = verbatim.lastIndexOf(name);
          if (at !== -1) verbatim.length = at;
        } else if (!token.endsWith('/>')) {
          verbatim.push(name);
        }
      }
      if (!closing && name === 'img' && verbatim.length === 0) {
        const alt = IMG_ALT_RE.exec(token);
        if (alt) {
          const text = decodeHtmlEntities(alt[2]).trim();
          if (text && HAS_LETTER_RE.test(text)) {
            pieces.push(alt[1]);
            addUnit(text, true);
            pieces.push(alt[3]);
            continue;
          }
        }
      }
      pieces.push(token);
      continue;
    }
    // A text run (or a stray "<", kept as it is).
    if (verbatim.length > 0 || token === '<') {
      pieces.push(token);
      continue;
    }
    const decoded = decodeHtmlEntities(token);
    const parts = /^(\s*)([\s\S]*?)(\s*)$/.exec(decoded);
    const core = parts ? parts[2] : decoded;
    if (!core || !HAS_LETTER_RE.test(core)) {
      pieces.push(token);
      continue;
    }
    // Leading / trailing white space stays outside the unit, so the spacing
    // around inline tags survives whatever the provider does with it.
    if (parts && parts[1]) pieces.push(escapeHtmlText(parts[1]));
    addUnit(core.replace(/\s+/g, ' '), false);
    if (parts && parts[3]) pieces.push(escapeHtmlText(parts[3]));
  }

  return {
    units,
    chars: units.reduce((n, u) => n + u.length, 0),
    render(translate) {
      let out = '';
      for (const piece of pieces) {
        if (typeof piece === 'string') {
          out += piece;
          continue;
        }
        const translated = translate(piece.text);
        const text =
          typeof translated === 'string' && translated.trim() !== ''
            ? // Providers answer with entities (`&#39;`): decode, then escape.
              decodeHtmlEntities(translated).trim()
            : piece.text;
        out += escapeHtmlText(text, piece.attribute);
      }
      return out;
    },
  };
}

/**
 * The markup of a document with everything translatable removed: every tag
 * in order, `alt` values blanked, text dropped. Two documents with the same
 * signature differ only in their text.
 */
export function htmlTagSignature(html: string): string {
  const out: string[] = [];
  for (const match of html.matchAll(TOKEN_RE)) {
    const token = match[0];
    if (!token.startsWith('<') || token.length === 1) continue;
    if (!TAG_NAME_RE.test(token)) continue;
    const alt = IMG_ALT_RE.exec(token);
    out.push(alt && /^<img\b/i.test(token) ? `${alt[1]}${alt[3]}` : token);
  }
  return out.join('');
}
