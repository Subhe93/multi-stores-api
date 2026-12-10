import {
  COLLECTION_NAME_MAX,
  OPTION_VALUE_MAX,
  TITLE_MAX,
  languageOf,
} from '../apply/apply.constants';
import { displayName, safeLine } from '../apply/text';
import { ROLY_SV_TERMS } from './terms/roly.sv-SE';
import type { TermOverrides } from './translate.types';

export type { TermOverrides };

// Phase 8, branch (a): curated term overrides. The supplier answers its
// target language with Spanish or English names for some option values
// ("Verde Botella", "TALLA ÚNICA ADULTO"), families ("SWEATSHIRTS") and
// genders ("Hombre"). A curated list per connector and target language
// wins over the supplier's own name (translate/resolver.ts).
//
// Keys:
//   colors, sizes  supplier colour / size code (exact);
//   families       family NAME, normalised (familyKey: NFC, inner spaces
//                  collapsed, trimmed, upper case), source or target name;
//                  the value is a singular product noun for the title
//                  ("Aneto Sweatshirt"), or '' (NO_FAMILY) for a family that
//                  is a season or collection ("CHRISTMAS"): the product then
//                  has no family name and the title is the model name only;
//   genders        supplier gender code (exact);
//   categories     supplier category id (exact, e.g. "novelty_roly"); the
//                  value is the name of the category's managed collection.
//
// Every map returned is own-key only (no prototype) and every value has
// passed the same cleaning the import applies to that kind of text.

/** The lookup form of a family name: NFC, trimmed, inner spaces collapsed, upper case. */
export function familyKey(v: string): string {
  return v
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLocaleUpperCase('en');
}

/** Family override value: the family is dropped (title = model name only). */
export const NO_FAMILY = '';

type Raw = Readonly<Record<string, unknown>> | undefined;

function cleanMap(
  raw: Raw,
  clean: (v: unknown) => string | null,
  key: (k: string) => string = (k) => k,
  keepEmpty = false,
): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (!raw || typeof raw !== 'object') return out;
  for (const k of Object.keys(raw)) {
    const rawValue = raw[k];
    if (!Object.hasOwn(raw, k) || typeof rawValue !== 'string') continue;
    // A blank value is kept only where it means something (NO_FAMILY).
    const value =
      keepEmpty && rawValue.trim() === '' ? NO_FAMILY : clean(rawValue);
    const id = key(k);
    if (value === null || id === '') continue;
    out[id] = value;
  }
  return out;
}

/** Cleans one raw term list into own-key maps of import-ready values. */
export function cleanTermOverrides(raw: {
  colors?: Raw;
  sizes?: Raw;
  families?: Raw;
  genders?: Raw;
  categories?: Raw;
}): TermOverrides {
  return {
    colors: cleanMap(raw.colors, (v) => displayName(v, OPTION_VALUE_MAX)),
    sizes: cleanMap(raw.sizes, (v) => safeLine(v, OPTION_VALUE_MAX)),
    families: cleanMap(
      raw.families,
      (v) => displayName(v, TITLE_MAX),
      familyKey,
      true,
    ),
    genders: cleanMap(raw.genders, (v) => displayName(v, TITLE_MAX)),
    categories: cleanMap(raw.categories, (v) =>
      displayName(v, COLLECTION_NAME_MAX),
    ),
  };
}

let rolySv: TermOverrides | null = null;

/**
 * The curated overrides of a connector and a target language; null when
 * there is none. Only Roly into Swedish has a list today.
 */
export function termOverridesFor(
  connectorKey: string | null | undefined,
  targetLang: string | null | undefined,
): TermOverrides | null {
  if (typeof connectorKey !== 'string' || typeof targetLang !== 'string') {
    return null;
  }
  if (connectorKey === 'roly' && languageOf(targetLang) === 'sv') {
    rolySv ??= cleanTermOverrides(ROLY_SV_TERMS);
    return rolySv;
  }
  return null;
}

/** Own-key lookup in an override map; null when absent. */
export function overrideOf(
  map: Record<string, string> | undefined,
  key: string | null | undefined,
): string | null {
  if (!map || typeof key !== 'string' || key === '') return null;
  if (!Object.hasOwn(map, key)) return null;
  const v = map[key];
  return typeof v === 'string' && v !== '' ? v : null;
}

/**
 * The curated family of a family name (source or target): a name, '' when
 * the curated list drops the family (NO_FAMILY), null when not listed.
 */
export function familyOverrideOf(
  map: Record<string, string> | undefined,
  name: string | null | undefined,
): string | null {
  if (!map || typeof name !== 'string') return null;
  const key = familyKey(name);
  if (key === '' || !Object.hasOwn(map, key)) return null;
  const v = map[key];
  return typeof v === 'string' ? v : null;
}
