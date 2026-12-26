import { createHash } from 'crypto';
import {
  bodyTokens,
  fold,
  normaliseCode,
  lowerSurface,
  stripHtml,
  surfaceWords,
  tokenise,
  uniqueTokens,
} from './search-text';

/**
 * From the rows of one product to its search documents, one per locale the
 * product has a translation in (plans/smart-search/PLAN.md, stage 1). Pure:
 * no Prisma, no Nest. The caller (SearchIndexService) reads the rows and
 * writes the result; nothing here knows a table.
 *
 * Fields and what they hold:
 *   title_tokens  the title
 *   key_tokens    collections and labels, tags, variant option names, values
 *                 and their labels in the locale, brand, category name, short
 *                 description
 *   body_tokens   the description without HTML (first BODY_MAX_CHARS
 *                 characters), stop words of the locale removed
 *   codes         sku / mpn / gtin of the product and its active variants,
 *                 and the supplier's model code / article number of a
 *                 supplier-synced product (supplierCodeOf)
 */

/** Raise when the builder output changes: every row is rewritten once. */
export const DOC_BUILDER_VERSION = 1;

export const BODY_MAX_CHARS = 4000;
export const SHORT_DESCRIPTION_MAX_CHARS = 600;
export const TITLE_MAX_TOKENS = 48;
export const KEY_MAX_TOKENS = 240;
export const BODY_MAX_TOKENS = 400;
export const CODES_MAX = 400;

export type SearchDocKind = 'p' | 'cp';

export interface SearchSourceTranslation {
  locale: string;
  title: string | null;
  description?: string | null;
  short_description?: string | null;
  /** ProductTranslation.variant_option_labels of the locale (raw JSON). */
  variant_option_labels?: unknown;
}

export interface SearchSource {
  kind: SearchDocKind;
  id: string;
  translations: SearchSourceTranslation[];
  brand?: string | null;
  /**
   * sku / mpn / gtin values as stored, and supplier codes read with
   * supplierCodeOf (nulls allowed).
   */
  codes: (string | null | undefined)[];
  /** Free-text tags of the product. */
  tags: string[];
  /** Names per locale of every collection / label the product is in. */
  collections: Record<string, string>[];
  /** Names per locale of the platform category, or null. */
  category: Record<string, string> | null;
  /** `options` maps of the active variants ({ "Färg": "Svart" }). */
  variantOptions: unknown[];
}

export interface SearchDocDraft {
  kind: SearchDocKind;
  ref_id: string;
  locale: string;
  title_norm: string;
  title_tokens: string[];
  key_tokens: string[];
  body_tokens: string[];
  codes: string[];
  source_hash: string;
}

const SUPPLIER_REF_RE = /^sup:[^:]+:(?:model|variant):(.+)$/;

/**
 * The supplier's code inside an importer reference of the supplier sync:
 * the article number of `sup:<connector>:variant:<sku>`, the model code of
 * `sup:<connector>:model:<code>`. Null for anything else (a WooCommerce
 * reference, no reference). A supplier-synced variant often keeps its
 * article number nowhere else. Only the code is returned: the reference
 * itself is internal and must never reach a search document.
 */
export function supplierCodeOf(
  externalRef: string | null | undefined,
): string | null {
  if (!externalRef) return null;
  const code = SUPPLIER_REF_RE.exec(externalRef)?.[1]?.trim();
  return code ? code : null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The name in `locale`, else every name (a store with one language). */
function namesFor(names: Record<string, string>, locale: string): string[] {
  const own = names[locale];
  if (typeof own === 'string' && own.trim()) return [own];
  return Object.values(names).filter(
    (n): n is string => typeof n === 'string' && n.trim() !== '',
  );
}

/** Option names and values of the variants, as typed (canonical strings). */
function optionTexts(variantOptions: unknown[]): {
  names: Set<string>;
  values: Map<string, Set<string>>;
} {
  const names = new Set<string>();
  const values = new Map<string, Set<string>>();
  for (const options of variantOptions) {
    if (!isRecord(options)) continue;
    for (const [name, value] of Object.entries(options)) {
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      names.add(name);
      let set = values.get(name);
      if (!set) {
        set = new Set();
        values.set(name, set);
      }
      set.add(String(value));
    }
  }
  return { names, values };
}

/** Labels of the option names / values in one locale (M159), as texts. */
function optionLabelTexts(
  raw: unknown,
  options: { names: Set<string>; values: Map<string, Set<string>> },
): string[] {
  if (!isRecord(raw)) return [];
  const out: string[] = [];
  if (isRecord(raw.names)) {
    for (const name of options.names) {
      const label = raw.names[name];
      if (typeof label === 'string') out.push(label);
    }
  }
  if (isRecord(raw.values)) {
    for (const [name, set] of options.values) {
      const labels = raw.values[name];
      if (!isRecord(labels)) continue;
      for (const value of set) {
        const label = labels[value];
        if (typeof label === 'string') out.push(label);
      }
    }
  }
  return out;
}

function hashOf(doc: Omit<SearchDocDraft, 'source_hash'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        DOC_BUILDER_VERSION,
        doc.title_norm,
        doc.title_tokens,
        doc.key_tokens,
        doc.body_tokens,
        doc.codes,
      ]),
    )
    .digest('hex');
}

/** Different spellings counted per token; later ones are not counted. */
export const SPELLINGS_PER_TOKEN = 4;

/**
 * How often each token is written which way in the texts of a store
 * ("troja" -> tröja x 12, troja x 1), lower case. Feeds
 * StoreSearchTerm.display: a correction is shown to the shopper in the
 * store's own spelling, not as the folded token.
 */
export type SpellingCounts = Map<string, Map<string, number>>;

function countSpellings(into: SpellingCounts, text: string): void {
  for (const word of surfaceWords(text)) {
    const spelling = lowerSurface(word.surface);
    let counts = into.get(word.token);
    if (!counts) {
      counts = new Map();
      into.set(word.token, counts);
    }
    const n = counts.get(spelling);
    if (n !== undefined) counts.set(spelling, n + 1);
    else if (counts.size < SPELLINGS_PER_TOKEN) counts.set(spelling, 1);
  }
}

/**
 * The spelling a token is shown in: the most frequent one (ties: the first
 * in code unit order, so a rebuild of unchanged texts picks the same). ''
 * when it is the token itself or nothing was counted.
 */
export function displayOf(token: string, spellings: SpellingCounts): string {
  let best = '';
  let bestCount = 0;
  for (const [spelling, n] of spellings.get(token) ?? []) {
    if (n > bestCount || (n === bestCount && spelling < best)) {
      best = spelling;
      bestCount = n;
    }
  }
  return best === token ? '' : best;
}

/**
 * One document per translation with a non-empty title. A product without
 * such a translation yields nothing (it cannot be listed by title either).
 * With `spellings`, the written forms of the indexed texts are counted
 * into it (the documents themselves are the same with or without).
 */
export function buildSearchDocs(
  source: SearchSource,
  spellings?: SpellingCounts,
): SearchDocDraft[] {
  const codes = uniqueTokens(
    source.codes
      .map((c) => normaliseCode(c))
      .filter((c): c is string => c !== null)
      .sort(),
    CODES_MAX,
  );
  const options = optionTexts(source.variantOptions);
  const optionKeyTexts: string[] = [
    ...options.names,
    ...[...options.values.values()].flatMap((set) => [...set]),
  ];

  const docs: SearchDocDraft[] = [];
  const seenLocales = new Set<string>();
  for (const tr of source.translations) {
    const locale = (tr.locale ?? '').trim();
    const title = (tr.title ?? '').trim();
    if (!locale || !title || seenLocales.has(locale)) continue;
    seenLocales.add(locale);

    const titleTokens = tokenise(title);
    // Most telling texts first: when a product has more key words than
    // the cap, the tail (variant values, short description) is cut.
    const keyTexts: string[] = [
      ...source.collections.flatMap((names) => namesFor(names, locale)),
      ...source.tags,
      ...(source.brand ? [source.brand] : []),
      ...(source.category ? namesFor(source.category, locale) : []),
      ...optionLabelTexts(tr.variant_option_labels, options),
      ...optionKeyTexts,
      stripHtml(tr.short_description).slice(0, SHORT_DESCRIPTION_MAX_CHARS),
    ];
    const body = stripHtml(tr.description).slice(0, BODY_MAX_CHARS);
    if (spellings) {
      countSpellings(spellings, title);
      for (const text of keyTexts) countSpellings(spellings, text);
      countSpellings(spellings, body);
    }

    const draft: Omit<SearchDocDraft, 'source_hash'> = {
      kind: source.kind,
      ref_id: source.id,
      locale,
      title_norm: titleTokens.join(' ') || fold(title),
      title_tokens: uniqueTokens(titleTokens, TITLE_MAX_TOKENS),
      // Sorted after the cap: the order of collections / variants in the
      // rows must not change the hash.
      key_tokens: uniqueTokens(
        keyTexts.flatMap((t) => tokenise(t)),
        KEY_MAX_TOKENS,
      ).sort(),
      body_tokens: uniqueTokens(bodyTokens(body, locale), BODY_MAX_TOKENS),
      codes,
    };
    docs.push({ ...draft, source_hash: hashOf(draft) });
  }
  return docs;
}
