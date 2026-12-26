import { createHash } from 'node:crypto';
import { stripHtml } from '../search-text';

// The text of a product that is embedded (smart search stage 2): the recipe
// the benchmark was run with. One text, so one vector, per product. Pure.
//
//   title. collection path. first 300 characters of the description
//
// No price, stock, cost or code enters the text, and no name of an INTERNAL
// collection (a private label of the creator; the stage 1 rule).

/** Characters of the description that enter the text. */
export const EMBED_DESC_CHARS = 300;
/** Longest text sent to the model. */
export const EMBED_TEXT_MAX_CHARS = 600;

export interface VectorTranslation {
  locale: string;
  title?: string | null;
  description?: string | null;
  short_description?: string | null;
}

/** A collection row as the path walk needs it. */
export interface VectorCollection {
  parent_id: string | null;
  /** Active and PUBLIC: only such a row gives a name. */
  public: boolean;
  /** locale -> name */
  names: Record<string, string>;
}

/**
 * The translation whose text is embedded: the store's primary locale when
 * the product has it (with a title), else the first one by locale.
 */
export function pickTranslation<T extends VectorTranslation>(
  translations: readonly T[],
  primaryLocale: string | null | undefined,
): T | null {
  const titled = translations.filter((t) => (t.title ?? '').trim() !== '');
  if (!titled.length) return null;
  const primary = primaryLocale
    ? titled.find((t) => t.locale === primaryLocale)
    : undefined;
  if (primary) return primary;
  return [...titled].sort((a, b) =>
    a.locale < b.locale ? -1 : a.locale > b.locale ? 1 : 0,
  )[0];
}

/**
 * The collection a product's path starts at: its primary collection when
 * that one is public, else the public linked collection with the lowest id.
 */
export function pathStartOf(
  primaryId: string | null | undefined,
  linkedIds: readonly string[],
  collections: ReadonlyMap<string, VectorCollection>,
): string | null {
  if (primaryId && collections.get(primaryId)?.public) return primaryId;
  const linked = linkedIds.filter((id) => collections.get(id)?.public).sort();
  return linked[0] ?? null;
}

/**
 * Names from the root down to `startId`, in `locale`. A row that is not
 * public (INTERNAL or inactive) or has no name in the locale gives no name;
 * the walk goes on to its parent.
 */
export function collectionPathOf(
  startId: string | null,
  collections: ReadonlyMap<string, VectorCollection>,
  locale: string,
): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  let id = startId;
  while (id && !seen.has(id) && seen.size < 12) {
    seen.add(id);
    const row = collections.get(id);
    if (!row) break;
    const name = row.public ? (row.names[locale] ?? '').trim() : '';
    if (name) names.unshift(name);
    id = row.parent_id;
  }
  return names;
}

export function vectorText(input: {
  title: string | null | undefined;
  collectionPath: readonly string[];
  short_description?: string | null;
  description?: string | null;
}): string {
  const title = (input.title ?? '').replace(/\s+/g, ' ').trim();
  if (!title) return '';
  const short = stripHtml(input.short_description).trim();
  const body = (short || stripHtml(input.description))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, EMBED_DESC_CHARS)
    .trim();
  return [title, input.collectionPath.join(' > '), body]
    .filter(Boolean)
    .join('. ')
    .slice(0, EMBED_TEXT_MAX_CHARS);
}

/** Hash that decides whether a stored vector is still the one of the text. */
export function vectorTextHash(modelKey: string, text: string): string {
  return createHash('sha256').update(`${modelKey}\n${text}`).digest('hex');
}
