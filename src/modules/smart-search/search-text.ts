/**
 * Text folding and tokenising of the smart_search app (plans/smart-search/
 * PLAN.md, stage 1). Pure: no Prisma, no Nest. The same functions run on
 * both sides (documents at index time, the query at request time), which is
 * what makes "troja" find "Tröja": neither side keeps the accent.
 *
 * No Postgres extension is involved (no unaccent, no pg_trgm): the database
 * only stores and intersects the folded tokens.
 */

/** Longest query text that is looked at. */
export const QUERY_MAX_CHARS = 100;
/** Most words of a query that take part in the match. */
export const QUERY_MAX_TOKENS = 8;
/** Token length bounds (shorter and longer pieces are dropped). */
export const TOKEN_MIN_LENGTH = 2;
export const TOKEN_MAX_LENGTH = 40;
/** Code (sku / mpn / gtin) length bounds after normalising. */
export const CODE_MIN_LENGTH = 3;
export const CODE_MAX_LENGTH = 64;

// Letters that NFKD does not decompose into a base letter and a mark.
const SPECIAL_LETTERS: Record<string, string> = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  đ: 'd',
  ð: 'd',
  ł: 'l',
  þ: 'th',
  // Turkish dotless i ("ışık" and "isik" meet).
  ı: 'i',
  // Arabic letter forms that are typed interchangeably.
  '\u0671': '\u0627', // alef wasla -> alef
  '\u0649': '\u064A', // alef maksura -> ya
  '\u0629': '\u0647', // ta marbuta -> ha
  '\u06A9': '\u0643', // Persian kaf -> kaf
  '\u06CC': '\u064A', // Persian ya -> ya
};
const SPECIAL_RE = /[ßæœøđðłþı\u0671\u0649\u0629\u06A9\u06CC]/g;

// Latin combining marks; Arabic tashkeel, hamza / madda marks left by NFKD,
// superscript alef, Quranic marks and the tatweel (kashida).
const MARKS_RE =
  /[\u0300-\u036F\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E8\u06EA-\u06ED\u0640]/g;
const ARABIC_DIGITS_RE = /[\u0660-\u0669\u06F0-\u06F9]/g;

/**
 * Lower case, no accents, one spelling per letter:
 *   å ä ö ü é ç ş ğ İ -> a a o u e c s g i, ß -> ss, ı -> i,
 *   Arabic: no tashkeel / tatweel, أ إ آ ٱ -> ا, ى -> ي, ة -> ه, ؤ -> و,
 *   ئ -> ي, Arabic-Indic digits -> 0-9.
 * Punctuation and spacing are left to the tokeniser.
 */
export function fold(input: string): string {
  if (!input) return '';
  return input
    .toLowerCase()
    .normalize('NFKD')
    .replace(MARKS_RE, '')
    .replace(SPECIAL_RE, (ch) => SPECIAL_LETTERS[ch] ?? ch)
    .replace(ARABIC_DIGITS_RE, (d) => {
      const code = d.charCodeAt(0);
      return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
    });
}

const WORD_RE = /[\p{L}\p{N}]+/gu;
const ARABIC_ARTICLE = '\u0627\u0644';

/** Drops the Arabic definite article when a word of 3+ letters is left. */
function stripArabicArticle(token: string): string {
  return token.length >= 5 && token.startsWith(ARABIC_ARTICLE)
    ? token.slice(2)
    : token;
}

/**
 * Folded words of a text, in order, duplicates kept. A word is a run of
 * letters and digits; everything else separates ("t-shirt" -> "shirt",
 * the one-letter piece is dropped).
 */
export function tokenise(text: string | null | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const raw of fold(text).match(WORD_RE) ?? []) {
    const token = stripArabicArticle(raw);
    if (token.length < TOKEN_MIN_LENGTH || token.length > TOKEN_MAX_LENGTH) {
      continue;
    }
    out.push(token);
  }
  return out;
}

// A word as written: letters, digits and the marks on them (an accent typed
// as a combining mark, Arabic tashkeel).
const SURFACE_WORD_RE = /[\p{L}\p{N}\p{M}]+/gu;
/** Longest spelling kept for display. */
export const SURFACE_MAX_LENGTH = 64;

export interface SurfaceWord {
  /** The token `tokenise` yields for the word. */
  token: string;
  /** The word as written (NFC, tatweel removed), case kept. */
  surface: string;
}

/**
 * The words of a text as they are written, each with its token: what a
 * shopper is shown instead of a folded token ("tröja", not "troja";
 * "قهوة", not "قهوه"; the Arabic article kept). Display only: matching
 * always uses `tokenise`. A written word that does not fold to exactly one
 * token (or is too long) is left out, so a caller must be ready to fall
 * back to the token itself.
 */
export function surfaceWords(text: string | null | undefined): SurfaceWord[] {
  if (!text) return [];
  const out: SurfaceWord[] = [];
  for (const raw of text.match(SURFACE_WORD_RE) ?? []) {
    const tokens = tokenise(raw);
    if (tokens.length !== 1) continue;
    const surface = raw.normalize('NFC').replace(/\u0640/g, '');
    if (!surface || surface.length > SURFACE_MAX_LENGTH) continue;
    out.push({ token: tokens[0], surface });
  }
  return out;
}

/**
 * Lower case of a written word for display. "İ" is lowered to "i" (plain
 * toLowerCase leaves a combining dot behind).
 */
export function lowerSurface(surface: string): string {
  return surface
    .replace(/\u0130/g, 'i')
    .toLowerCase()
    .normalize('NFC');
}

/** Distinct tokens in first-seen order, at most `max`. */
export function uniqueTokens(tokens: Iterable<string>, max: number): string[] {
  const seen = new Set<string>();
  for (const t of tokens) {
    if (seen.size >= max) break;
    seen.add(t);
  }
  return [...seen];
}

/**
 * A product code as it is compared: folded, letters and digits only
 * ("AB-123/x" -> "ab123x"). Null when too short or too long to be a code.
 */
export function normaliseCode(value: string | null | undefined): string | null {
  if (!value) return null;
  const code = (fold(value).match(WORD_RE) ?? []).join('');
  return code.length >= CODE_MIN_LENGTH && code.length <= CODE_MAX_LENGTH
    ? code
    : null;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
  hellip: ' ',
  aring: 'å',
  Aring: 'Å',
  auml: 'ä',
  Auml: 'Ä',
  ouml: 'ö',
  Ouml: 'Ö',
  uuml: 'ü',
  Uuml: 'Ü',
  szlig: 'ß',
  eacute: 'é',
  Eacute: 'É',
  egrave: 'è',
  ecirc: 'ê',
  agrave: 'à',
  acirc: 'â',
  ccedil: 'ç',
  Ccedil: 'Ç',
  ocirc: 'ô',
  ucirc: 'û',
  ugrave: 'ù',
  icirc: 'î',
  iuml: 'ï',
  oslash: 'ø',
  aelig: 'æ',
};

function decodeEntity(match: string, body: string): string {
  if (body[0] === '#') {
    const hex = body[1] === 'x' || body[1] === 'X';
    const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ' ';
    try {
      return String.fromCodePoint(code);
    } catch {
      return ' ';
    }
  }
  return NAMED_ENTITIES[body] ?? ' ';
}

/**
 * Longest HTML fragment that is looked at; the rest is cut before anything
 * else happens. The index keeps the first few thousand characters of the
 * plain text, so only a fragment with a huge inline payload loses text.
 */
export const STRIP_HTML_MAX_INPUT = 200_000;

const SCRIPT_CLOSE_RE = /<\/script\s*>/gi;
const STYLE_CLOSE_RE = /<\/style\s*>/gi;
const RAW_TEXT_OPEN_RE = /^<(script|style)(?![a-z0-9_-])/i;

/**
 * `html` with comments, script / style elements and tags replaced by a
 * space. One pass, linear in the input whatever it holds: every search
 * moves forward only, and a search that found nothing ("-->", "</script>",
 * ">") is not repeated, so a run of unclosed openers costs one scan and
 * not one scan per opener.
 */
function dropMarkup(html: string): string {
  const parts: string[] = [];
  const n = html.length;
  let noCommentEnd = false;
  let noScriptEnd = false;
  let noStyleEnd = false;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i) parts.push(html.slice(i, lt));

    if (!noCommentEnd && html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end >= 0) {
        parts.push(' ');
        i = end + 3;
        continue;
      }
      noCommentEnd = true;
    }

    const gt = html.indexOf('>', lt + 1);
    if (gt < 0) {
      // No tag can close any more: the rest is text.
      i = lt;
      break;
    }

    const raw = RAW_TEXT_OPEN_RE.exec(html.slice(lt, lt + 8));
    if (raw) {
      const script = raw[1].toLowerCase() === 'script';
      if (!(script ? noScriptEnd : noStyleEnd)) {
        const close = script ? SCRIPT_CLOSE_RE : STYLE_CLOSE_RE;
        close.lastIndex = gt + 1;
        const found = close.exec(html);
        if (found) {
          parts.push(' ');
          i = found.index + found[0].length;
          continue;
        }
        if (script) noScriptEnd = true;
        else noStyleEnd = true;
      }
    }

    parts.push(' ');
    i = gt + 1;
  }
  if (i < n) parts.push(html.slice(i));
  return parts.join('');
}

/**
 * Plain text of an HTML fragment for indexing: script / style bodies and
 * comments removed, every tag replaced by a space, entities decoded. Not a
 * sanitiser: the result is only tokenised, never rendered. Runs
 * synchronously in the API process, so the input is cut to
 * STRIP_HTML_MAX_INPUT and the work is linear in it.
 */
export function stripHtml(html: string | null | undefined): string {
  if (!html) return '';
  const input =
    html.length > STRIP_HTML_MAX_INPUT
      ? html.slice(0, STRIP_HTML_MAX_INPUT)
      : html;
  return dropMarkup(input)
    .replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, decodeEntity)
    .replace(/\s+/g, ' ')
    .trim();
}

// ── Stop words and noise words ───────────────────────────────────────────────
// Written as people type them; folded once below. Stop words are function
// words; noise words say "I am looking for a gift" without naming a product
// ("present till barn" searches "barn").

const STOP_WORDS_RAW: Record<string, string> = {
  sv: 'och i att det som en på är av för med till den har de inte om ett men var sig så vi kan när eller från ut där än nu vid vår era min din sin denna detta dessa också mycket åt hos oss er jag du han hon',
  en: 'the a an and or of to in on for with is are was be by at as it this that these those from your our my you we i not but if so',
  de: 'der die das und oder ein eine einer eines einem einen den dem des zu zum zur in im an am auf für mit von vom bei ist sind war nicht auch als wie aus dass sich wir ihr sie er es ich du',
  fr: 'le la les un une des du de et ou à au aux en dans sur pour avec par est sont ce cet cette ces que qui ne pas se sa son ses nos vos mes je tu il elle nous vous ils elles',
  tr: 've veya ile için bir bu şu o da de mi mı mu mü ama gibi çok daha en her ne ki ya ben sen biz siz onlar',
  ar: 'في من إلى الى على عن مع هذا هذه ذلك تلك التي الذي و أو او ثم أن ان إن كان هو هي هم نحن انا أنا انت أنت ما لا لم لن قد كل عند بين',
};

const NOISE_WORDS_RAW: Record<string, string> = {
  sv: 'present presenter presenten gåva gåvor gåvan',
  en: 'gift gifts present presents',
  de: 'geschenk geschenke',
  fr: 'cadeau cadeaux',
  tr: 'hediye hediyeler hediyelik',
  ar: 'هدية هدايا',
};

function wordSets(raw: Record<string, string>): Record<string, Set<string>> {
  const out: Record<string, Set<string>> = {};
  for (const [lang, words] of Object.entries(raw)) {
    // Through the tokeniser, so the sets hold exactly what a text yields
    // (single letters such as "i" or "à" never become tokens and drop out).
    out[lang] = new Set(tokenise(words));
  }
  return out;
}

const STOP_WORDS = wordSets(STOP_WORDS_RAW);
const NOISE_WORDS = wordSets(NOISE_WORDS_RAW);
const NO_WORDS: ReadonlySet<string> = new Set();

/** Language of a locale parameter ("sv-SE" -> "sv"); '' when unusable. */
export function languageOf(locale: unknown): string {
  if (typeof locale !== 'string') return '';
  return locale.trim().toLowerCase().split(/[-_]/)[0] ?? '';
}

export function stopWordsOf(locale: unknown): ReadonlySet<string> {
  return STOP_WORDS[languageOf(locale)] ?? NO_WORDS;
}

export function noiseWordsOf(locale: unknown): ReadonlySet<string> {
  return NOISE_WORDS[languageOf(locale)] ?? NO_WORDS;
}

/** Tokens of a document body in `locale`, stop words of that language removed. */
export function bodyTokens(text: string, locale: string): string[] {
  const stop = stopWordsOf(locale);
  return tokenise(text).filter((t) => !stop.has(t));
}

export interface QueryPlan {
  /** Folded query after trimming and capping (cache key, phrase bonus). */
  folded: string;
  /** Distinct words that must match, in typed order. */
  tokens: string[];
  /**
   * `tokens[i]` as the shopper typed it (first occurrence; accents, Arabic
   * letter forms and the article kept), for the texts shown back to the
   * shopper. The token itself when the typed form is not known. Never part
   * of the match or of a cache key.
   */
  surface: string[];
  /**
   * Code spellings per token index: a document whose codes hold one of them
   * matches that token ("AB-123" is the tokens "ab" + "123" and the code
   * "ab123").
   */
  codes: string[][];
  /** Words left out as stop or noise words (empty when none). */
  dropped: string[];
}

/**
 * Reads a raw search text: cut to QUERY_MAX_CHARS, folded, split, stop and
 * noise words of the request language removed (kept when nothing else is
 * left, so "present" alone still searches), capped at QUERY_MAX_TOKENS.
 * Null when the text holds no word at all.
 */
export function planQuery(raw: unknown, locale: unknown): QueryPlan | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().slice(0, QUERY_MAX_CHARS);
  if (!text) return null;

  const pieces = text.split(/\s+/).filter(Boolean);
  // token -> code spellings of the pieces it came from.
  const codesOf = new Map<string, Set<string>>();
  const ordered: string[] = [];
  for (const piece of pieces) {
    const tokens = tokenise(piece);
    const code = normaliseCode(piece);
    for (const token of tokens) {
      if (!codesOf.has(token)) {
        codesOf.set(token, new Set());
        ordered.push(token);
      }
      if (code) codesOf.get(token)!.add(code);
    }
  }
  if (!ordered.length) return null;
  const typed = new Map<string, string>();
  for (const word of surfaceWords(text)) {
    if (!typed.has(word.token)) typed.set(word.token, word.surface);
  }

  // The whole text as one code ("ab 123" typed with a space).
  const whole = pieces.length > 1 ? normaliseCode(pieces.join('')) : null;

  const stop = stopWordsOf(locale);
  const noise = noiseWordsOf(locale);
  let kept = ordered.filter((t) => !stop.has(t) && !noise.has(t));
  if (!kept.length) kept = ordered.filter((t) => !stop.has(t));
  if (!kept.length) kept = ordered;
  kept = kept.slice(0, QUERY_MAX_TOKENS);
  const keptSet = new Set(kept);

  return {
    folded: tokenise(text).join(' '),
    tokens: kept,
    surface: kept.map((t) => typed.get(t) ?? t),
    codes: kept.map((t) => {
      const codes = new Set(codesOf.get(t));
      if (whole) codes.add(whole);
      return [...codes];
    }),
    dropped: ordered.filter((t) => !keptSet.has(t)),
  };
}
