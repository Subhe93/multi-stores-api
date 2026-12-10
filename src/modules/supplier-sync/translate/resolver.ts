import { createHash } from 'crypto';
import {
  COMPOSITION_SOURCE_MAX,
  DESCRIPTION_SOURCE_MAX,
  OPTION_VALUE_MAX,
  TITLE_MAX,
} from '../apply/apply.constants';
import type {
  LedgerModelText,
  LedgerModelView,
  LedgerVariantView,
  TextOrigin,
} from '../apply/apply.types';
import { displayName, modelText, safeLine, safeLines } from '../apply/text';
import { canonicalJson } from '../connectors/normalize.util';
import {
  familyOverrideOf,
  NO_FAMILY,
  overrideOf,
  type TermOverrides,
} from './term-overrides';
import {
  REALLY_TARGET_MIN_WORDS,
  TEXT_RESOLVER_REV,
  type TextModelField,
} from './translate.constants';
import {
  emptyTextTermMap,
  type FieldOrigin,
  type ResolvedField,
  type ResolveModelInput,
  type ResolveModelResult,
  type ResolvedModelText,
  type TermNameCount,
  type TextTermMap,
} from './translate.types';

// Phase 8, branch (a) (plans/namez-business/PHASE8-DESIGN.md, sections 2, 3
// and 6; PROBE-FINDINGS.md, phase 8). Pure: no database, no clock.
//
// The supplier answers `sv-SE` with its own Swedish text. This file decides,
// per model and per field, whether that text can be written:
//
//   - a field in the target language counts only when it is not empty and,
//     for a text of REALLY_TARGET_MIN_WORDS words or more, does not equal
//     the same field of the source language after normalisation (the
//     "really Swedish" test);
//   - the model name is copied from the source language and never tested;
//   - colour and size names come from ONE connection-wide map (majority of
//     the supplier's own target names), so a colour reads the same on every
//     model;
//   - a code-like size label ("XS", "3XL", "38", "11/12") is language
//     neutral: the source label is used when the target has none.
//
// Required fields: the description and the family name (they make the
// title and the body of the page; a page never mixes two languages there).
// Soft fields: the composition and the gender name fall back to the source
// text when the target has no usable value (composition is mostly fibre
// names and numbers; the gender name is not written to the product). Such
// a model is complete with text origin 'mixed'.
//
// Curated overrides (translate/term-overrides.ts) win over the supplier's
// own target names: colour and size names by code, the family name by its
// normalised source or target name, the gender name by gender code. A
// family the list drops (a season or collection) is written as no family.
//
// Nothing here logs, and no result carries a price.

/** Fields that make the model incomplete when the target has no usable value. */
export const REQUIRED_TEXT_FIELDS: readonly TextModelField[] = [
  'description',
  'family',
];
/** Fields that fall back to the source text when the target has no usable value. */
export const SOFT_TEXT_FIELDS: readonly TextModelField[] = [
  'composition',
  'gender',
];

/** NFC, trimmed, inner white space collapsed, lower case: the compare form. */
export function normalizeForCompare(v: string): string {
  return v
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLocaleLowerCase('sv');
}

/** Words of a text: runs of non-space characters that hold a letter or a digit. */
export function wordCount(v: string): number {
  let n = 0;
  for (const token of v.split(/\s+/u)) {
    if (/[\p{L}\p{N}]/u.test(token)) n += 1;
  }
  return n;
}

/**
 * The "really in the target language" test of one field (design section 2):
 * a target text that is empty never counts; one of REALLY_TARGET_MIN_WORDS
 * words or more counts only when it differs from the source text.
 */
export function isReallyTarget(
  target: string | null,
  source: string | null,
): boolean {
  if (target === null || target.trim() === '') return false;
  if (source === null || wordCount(target) < REALLY_TARGET_MIN_WORDS) {
    return true;
  }
  return normalizeForCompare(target) !== normalizeForCompare(source);
}

/**
 * A size label that is a code, not a word (design section 3, size rule):
 * digits, the letters X S M L, the signs `/ - + . ,` and spaces, at most 12
 * characters. Such a label reads the same in every language.
 */
export function isCodeLikeSize(label: string | null): boolean {
  if (label === null) return false;
  const t = label.trim();
  return t.length > 0 && t.length <= 12 && /^[0-9XSMLxsml/\-+., ]+$/u.test(t);
}

/** A field of a language as the import would write it; null when empty. */
function fieldText(
  text: LedgerModelText,
  field: TextModelField,
): string | null {
  switch (field) {
    case 'description': {
      const lines = safeLines(text.description, DESCRIPTION_SOURCE_MAX);
      return lines.length ? lines.join('\n') : null;
    }
    case 'composition': {
      const lines = safeLines(text.composition, COMPOSITION_SOURCE_MAX);
      return lines.length ? lines.join(' ') : null;
    }
    case 'family':
      return displayName(text.family, TITLE_MAX);
    case 'gender':
      return displayName(text.gender, TITLE_MAX);
  }
}

const variantEntry = (
  v: LedgerVariantView,
  lang: string,
): { color_src?: unknown; size?: unknown } | null => {
  const all = v.raw?.text;
  if (!all || typeof all !== 'object' || !Object.hasOwn(all, lang)) return null;
  const entry = all[lang];
  return entry && typeof entry === 'object' ? entry : null;
};

/** The colour name of a variant in a language, as an option value. */
export function variantColorName(
  v: LedgerVariantView,
  lang: string,
): string | null {
  return displayName(variantEntry(v, lang)?.color_src, OPTION_VALUE_MAX);
}

/** The size label of a variant in a language, as an option value. */
export function variantSizeName(
  v: LedgerVariantView,
  lang: string,
): string | null {
  return safeLine(variantEntry(v, lang)?.size, OPTION_VALUE_MAX);
}

const codeOf = (v: string | null): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The connection-wide option value names (design section 4.1, branch (a)
 * form): per colour code and per size code the supplier's target name that
 * most active variants carry, after the same cleaning the import applies to
 * an option value. Ties go to the lexicographically smallest name. A code
 * with more than one name is listed in `varies`.
 *
 * A name equal to the source-language name of the same variants (the
 * supplier sent its English name again) counts only for a code that has no
 * other name: English fall-back rows must not outvote the real Swedish
 * name ("Orange" may stay "Orange", but "White" never beats "Vit").
 *
 * A curated override of a code wins over every supplier name (also for a
 * code no row carries) and the code is not listed in `varies`.
 */
export function buildTermMap(
  rows: readonly TermNameCount[],
  overrides?: TermOverrides | null,
): TextTermMap {
  const map = emptyTextTermMap();
  // Own-key-only maps: a supplier code may be `__proto__` or `constructor`.
  map.colors = Object.create(null) as Record<string, string>;
  map.sizes = Object.create(null) as Record<string, string>;
  // Per kind and code: names that differ from the source name, and names
  // equal to it (used only when the first bucket is empty).
  type Buckets = { own: Map<string, number>; same: Map<string, number> };
  const tally = {
    color: new Map<string, Buckets>(),
    size: new Map<string, Buckets>(),
  };
  for (const row of rows) {
    if (row.kind !== 'color' && row.kind !== 'size') continue;
    const code = codeOf(row.code);
    if (code === null) continue;
    const name =
      row.kind === 'color'
        ? displayName(row.name, OPTION_VALUE_MAX)
        : safeLine(row.name, OPTION_VALUE_MAX);
    if (name === null) continue;
    const count = Number.isFinite(row.count) && row.count > 0 ? row.count : 0;
    if (count === 0) continue;
    const byCode = tally[row.kind];
    if (!byCode.has(code))
      byCode.set(code, { own: new Map(), same: new Map() });
    const source =
      typeof row.source_name === 'string'
        ? row.kind === 'color'
          ? displayName(row.source_name, OPTION_VALUE_MAX)
          : safeLine(row.source_name, OPTION_VALUE_MAX)
        : null;
    const same =
      source !== null &&
      normalizeForCompare(source) === normalizeForCompare(name);
    const names = same ? byCode.get(code)!.same : byCode.get(code)!.own;
    names.set(name, (names.get(name) ?? 0) + count);
  }
  for (const kind of ['color', 'size'] as const) {
    const out = kind === 'color' ? map.colors : map.sizes;
    const varies = kind === 'color' ? map.varies.colors : map.varies.sizes;
    for (const code of [...tally[kind].keys()].sort(byText)) {
      const buckets = tally[kind].get(code)!;
      const chosen = buckets.own.size ? buckets.own : buckets.same;
      const names = [...chosen.entries()].sort(
        (a, b) => b[1] - a[1] || byText(a[0], b[0]),
      );
      out[code] = names[0][0];
      if (names.length > 1) varies.push(code);
    }
  }
  if (overrides) {
    for (const kind of ['color', 'size'] as const) {
      const out = kind === 'color' ? map.colors : map.sizes;
      const curated = kind === 'color' ? overrides.colors : overrides.sizes;
      const overridden = new Set<string>();
      for (const code of Object.keys(curated).sort(byText)) {
        const name = overrideOf(curated, code);
        if (name === null) continue;
        out[code] = name;
        overridden.add(code);
      }
      if (kind === 'color') {
        map.varies.colors = map.varies.colors.filter((c) => !overridden.has(c));
      } else {
        map.varies.sizes = map.varies.sizes.filter((c) => !overridden.has(c));
      }
    }
  }
  return map;
}

/**
 * The target name of a colour or size code for one model: a curated
 * override, else the connection map, else the name a variant of the model itself carries in the target
 * language, else (sizes only) a code-like source label. Null: no name.
 */
export function termFor(
  axis: 'color' | 'size',
  code: string,
  variants: readonly LedgerVariantView[],
  terms: TextTermMap,
  targetLang: string,
  sourceLang: string,
  overrides?: TermOverrides | null,
): string | null {
  if (overrides) {
    const curated = overrideOf(
      axis === 'color' ? overrides.colors : overrides.sizes,
      code,
    );
    if (curated !== null) return curated;
  }
  const map = axis === 'color' ? terms.colors : terms.sizes;
  if (Object.hasOwn(map, code)) {
    const fromMap = map[code];
    if (typeof fromMap === 'string' && fromMap !== '') return fromMap;
  }
  const sorted = [...variants].sort((a, b) =>
    byText(a.supplier_sku, b.supplier_sku),
  );
  for (const v of sorted) {
    const vCode = codeOf(axis === 'color' ? v.color_code : v.size_code);
    if (vCode !== code) continue;
    const name =
      axis === 'color'
        ? variantColorName(v, targetLang)
        : variantSizeName(v, targetLang);
    if (name !== null) return name;
  }
  if (axis === 'size') {
    for (const v of sorted) {
      if (codeOf(v.size_code) !== code) continue;
      const label = variantSizeName(v, sourceLang);
      if (isCodeLikeSize(label)) return label;
    }
  }
  return null;
}

/**
 * The curated value of a model field: the family by its normalised source
 * or target name, the gender by the model's gender code. `{ value: null }`
 * when the curated list drops the family (a season or collection, not a
 * product type). Null when nothing is curated for the field.
 */
function curatedField(
  field: TextModelField,
  model: LedgerModelView,
  src: string | null,
  tgt: string | null,
  overrides: TermOverrides | null,
): { value: string | null } | null {
  if (overrides === null) return null;
  if (field === 'family') {
    for (const name of [src, tgt]) {
      const v = familyOverrideOf(overrides.families, name);
      if (v !== null) return { value: v === NO_FAMILY ? null : v };
    }
    return null;
  }
  if (field === 'gender') {
    const v = overrideOf(overrides.genders, model.gender);
    return v === null ? null : { value: v };
  }
  return null;
}

const sha256 = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Resolves the target-language text of one model (design section 6, branch
 * (a)). `input.variants` are the variants whose colour and size codes must
 * have a name for the model to be complete: the caller passes the active
 * ones.
 */
export function resolveModel(input: ResolveModelInput): ResolveModelResult {
  const { model, variants, terms } = input;
  const overrides = input.overrides ?? null;
  const source = modelText(model, input.source_lang);
  const target = modelText(model, input.target_lang);
  const origins: Partial<Record<ResolvedField, FieldOrigin>> = {};
  const missing: ResolveModelResult['missing'] = {
    fields: [],
    colors: [],
    sizes: [],
  };
  const notTarget: ResolvedField[] = [];
  const values: Record<TextModelField, string | null> = {
    description: null,
    composition: null,
    family: null,
    gender: null,
  };

  for (const field of [...REQUIRED_TEXT_FIELDS, ...SOFT_TEXT_FIELDS]) {
    const src = fieldText(source, field);
    const tgt = fieldText(target, field);
    const curated = curatedField(field, model, src, tgt, overrides);
    if (curated !== null) {
      // A dropped family (value null) is a curated decision, not a missing
      // field: the model stays complete and the title is the model name.
      values[field] = curated.value;
      origins[field] = 'supplier';
      continue;
    }
    if (tgt !== null && isReallyTarget(tgt, src)) {
      values[field] = tgt;
      origins[field] = 'supplier';
      continue;
    }
    if (tgt !== null) notTarget.push(field);
    // Neither language has the field: nothing to write, nothing missing.
    if (src === null) continue;
    if (SOFT_TEXT_FIELDS.includes(field)) {
      values[field] = src;
      origins[field] = 'source';
    } else {
      missing.fields.push(field);
    }
  }

  // The model name: copied, never translated, never tested.
  const title =
    safeLine(source.title_src, TITLE_MAX) ??
    safeLine(target.title_src, TITLE_MAX);

  const colors = Object.create(null) as Record<string, string>;
  const sizes = Object.create(null) as Record<string, string>;
  const colorCodes = new Set<string>();
  const sizeCodes = new Set<string>();
  for (const v of variants) {
    const c = codeOf(v.color_code);
    const s = codeOf(v.size_code);
    if (c !== null) colorCodes.add(c);
    if (s !== null) sizeCodes.add(s);
  }
  for (const code of [...colorCodes].sort(byText)) {
    const name = termFor(
      'color',
      code,
      variants,
      terms,
      input.target_lang,
      input.source_lang,
      overrides,
    );
    if (name === null) missing.colors.push(code);
    else colors[code] = name;
  }
  for (const code of [...sizeCodes].sort(byText)) {
    const name = termFor(
      'size',
      code,
      variants,
      terms,
      input.target_lang,
      input.source_lang,
      overrides,
    );
    if (name === null) missing.sizes.push(code);
    else sizes[code] = name;
  }
  if (colorCodes.size) {
    origins.color_src = missing.colors.length ? undefined : 'supplier';
  }
  if (sizeCodes.size) {
    origins.size = missing.sizes.length ? undefined : 'supplier';
  }
  for (const key of ['color_src', 'size'] as const) {
    if (origins[key] === undefined) delete origins[key];
  }

  const body = {
    title_src: title,
    family: values.family,
    gender: values.gender,
    description: values.description,
    composition: values.composition,
    colors,
    sizes,
  };
  const text: ResolvedModelText = {
    ...body,
    rev: sha256(canonicalJson({ r: TEXT_RESOLVER_REV, ...body })),
  };
  const complete =
    title !== null &&
    missing.fields.length === 0 &&
    missing.colors.length === 0 &&
    missing.sizes.length === 0;
  const origin: TextOrigin = Object.values(origins).includes('source')
    ? 'mixed'
    : 'supplier';
  return { complete, text, origins, missing, not_target: notTarget, origin };
}
