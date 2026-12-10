import type {
  LedgerModelView,
  LedgerVariantView,
  TextOrigin,
} from '../apply/apply.types';
import {
  readTextQueued,
  UNTRANSLATED_POLICIES,
  type TextMode,
  type TextQueuedSettings,
  type UntranslatedPolicy,
} from '../supplier-sync.constants';
import {
  TEXT_SOURCE_LANG_DEFAULT,
  TEXT_TARGET_LANG_DEFAULT,
  type TextModelField,
  type TextVariantField,
} from './translate.constants';

// Contracts of phase 8, branch (a) ONLY (plans/namez-business/PHASE8-DESIGN.md,
// sections 2, 6, 7, 12, 13): the supplier's own Swedish text is read as a
// second source language and laid over the ledger view before stage B plans.
//
// What is NOT built (decided by PROBE-FINDINGS.md, phase 8): machine
// translation, the provider port, the key, the run kind TRANSLATE, the four
// tables of PHASE8-DESIGN section 5. Branch (a) needs no table: the text is
// already in the ledger (`raw.text['sv-SE']`, written by every fetch with
// two source languages), the resolver runs in memory per batch, "never
// backwards" is read from SupplierModel.applied (text_lang), and option
// values stay consistent through one connection-wide term map built per run
// from the ledger (one statement on the app's own table, see
// SupplierTermSource).

export type { TextMode, TextQueuedSettings, UntranslatedPolicy };
export { readTextQueued };

// =============================================================================
// 1. Settings (SupplierConnection.config.translation)
// =============================================================================

export interface TextSettings {
  /** Off by default: stage B behaves exactly as in phase 2. */
  enabled: boolean;
  mode: TextMode;
  source_lang: string;
  target_lang: string;
  untranslated: UntranslatedPolicy;
}

export const DEFAULT_TEXT_SETTINGS: Readonly<TextSettings> = Object.freeze({
  enabled: false,
  mode: 'supplier_first',
  source_lang: TEXT_SOURCE_LANG_DEFAULT,
  target_lang: TEXT_TARGET_LANG_DEFAULT,
  untranslated: 'source_draft',
});

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const langOf = (v: unknown, fallback: string): string =>
  typeof v === 'string' && v.trim() && v.trim().length <= 10
    ? v.trim()
    : fallback;

/** `config.translation` with every default filled in. Lenient, never throws. */
export function resolveTextSettings(config: unknown): TextSettings {
  const c = isObject(config) ? config : {};
  const o = isObject(c.translation) ? c.translation : {};
  const d = DEFAULT_TEXT_SETTINGS;
  return {
    enabled: o.enabled === true,
    mode: 'supplier_first',
    source_lang: langOf(o.source_lang, d.source_lang),
    target_lang: langOf(o.target_lang, d.target_lang),
    untranslated:
      typeof o.untranslated === 'string' &&
      (UNTRANSLATED_POLICIES as readonly string[]).includes(o.untranslated)
        ? (o.untranslated as UntranslatedPolicy)
        : d.untranslated,
  };
}

/**
 * The snapshot for `options.queued.translation`, or null (translation off,
 * or source and target not both languages of the run). The API copies it
 * when it queues an IMPORT run; the scheduler when it queues a CATALOG run.
 */
export function toTextQueued(
  settings: TextSettings,
  sourceLangs: readonly string[],
): TextQueuedSettings | null {
  if (!settings.enabled) return null;
  if (settings.source_lang === settings.target_lang) return null;
  if (
    !sourceLangs.includes(settings.source_lang) ||
    !sourceLangs.includes(settings.target_lang)
  ) {
    return null;
  }
  return readTextQueued({ ...settings, enabled: true });
}

// =============================================================================
// 2. The resolver (pure, translate/resolver.ts)
// =============================================================================

/**
 * The target-language text of one model in exactly the shape the ledger
 * view already has for a language (PHASE8-DESIGN 6).
 */
export interface ResolvedModelText {
  /** Copied from the source language, never translated. */
  title_src: string | null;
  family: string | null;
  gender: string | null;
  description: string | null;
  composition: string | null;
  /** By colour code / size code, from the connection-wide term map. */
  colors: Record<string, string>;
  sizes: Record<string, string>;
  /** sha256 of the source fields and term names used (AppliedProduct.text_rev). */
  rev: string;
}

export type ResolvedField = TextModelField | TextVariantField;

/** Where each field came from: the supplier's target text, or the source text (only when the target field is empty in both). */
export type FieldOrigin = 'supplier' | 'source';

export interface ResolveModelResult {
  /**
   * Every non-empty source field has a usable target value: every
   * description line, the composition, family and gender names when the
   * source has them, every colour and size code of the active variants.
   */
  complete: boolean;
  text: ResolvedModelText;
  origins: Partial<Record<ResolvedField, FieldOrigin>>;
  /** What is missing: field names, and colour / size codes. */
  missing: { fields: ResolvedField[]; colors: string[]; sizes: string[] };
  /** Fields whose target text equalled the source (TEXT_NOT_TARGET). */
  not_target: ResolvedField[];
  /** AppliedProduct.text_origin when the text is written. */
  origin: TextOrigin;
}

export interface ResolveModelInput {
  model: LedgerModelView;
  /** The model's active variants. */
  variants: LedgerVariantView[];
  terms: TextTermMap;
  source_lang: string;
  target_lang: string;
  /** Curated names of the connector and target language (term-overrides.ts). */
  overrides?: TermOverrides | null;
}

// =============================================================================
// 3. Connection-wide option value names (consistency across models)
// =============================================================================

/**
 * One target name per colour code and per size code for the whole
 * connection: the most frequent supplier name over the connection's active
 * ledger variants (ties: the lexicographically smallest), so the same
 * colour reads the same on every model. Built once per run.
 */
export interface TextTermMap {
  colors: Record<string, string>;
  sizes: Record<string, string>;
  /** Codes with more than one target name (TERM_NAME_VARIES, counted). */
  varies: { colors: string[]; sizes: string[] };
}

/**
 * Curated names of one connector and target language
 * (translate/term-overrides.ts). They win over the supplier's own target
 * names. Keys: colour code, size code, normalised upper-case family name,
 * gender code.
 */
export interface TermOverrides {
  colors: Record<string, string>;
  sizes: Record<string, string>;
  families: Record<string, string>;
  genders: Record<string, string>;
  /** Collection name by supplier category id (exact). */
  categories: Record<string, string>;
}

export const emptyTextTermMap = (): TextTermMap => ({
  colors: {},
  sizes: {},
  varies: { colors: [], sizes: [] },
});

/** One distinct (code, name) pair and how many active variants carry it. */
export interface TermNameCount {
  kind: 'color' | 'size';
  code: string;
  /** Target-language name as the supplier sent it. */
  name: string;
  /** Source-language name of the same variants (the "really target" test). */
  source_name: string | null;
  count: number;
}

/**
 * Reads the distinct colour and size names of the connection's active
 * ledger variants in the target language (ONE grouped statement on
 * "SupplierVariant", the app's own table). Bound in the runner module.
 */
export abstract class SupplierTermSource {
  abstract termCounts(
    connectionId: string,
    targetLang: string,
    sourceLang: string,
  ): Promise<TermNameCount[]>;
}

// =============================================================================
// 4. Stage B overlay (pure, apply/text-overlay.ts)
// =============================================================================

export interface TextOverlayInput {
  models: LedgerModelView[];
  /** Active variants by model code. */
  variants: Map<string, LedgerVariantView[]>;
  terms: TextTermMap;
  queued: TextQueuedSettings;
  /** Curated names of the connector and target language (term-overrides.ts). */
  overrides?: TermOverrides | null;
}

export interface TextOverlayResult {
  /** The views with `raw.text[target]` replaced by the resolved text and `text_status` set. */
  models: LedgerModelView[];
  variants: Map<string, LedgerVariantView[]>;
  /** Resolution per model code, for the report and AppliedProduct.text_rev / text_origin. */
  resolved: Map<string, ResolveModelResult>;
  counts: { complete: number; held: number; untranslated: number };
}

// =============================================================================
// 5. Owner route view (settings card)
// =============================================================================

export interface TextSettingsView {
  settings: TextSettings;
  /** The connection's source languages (config.source_langs). */
  source_langs: string[];
  /** The store's primary locale ('sv'). */
  primary_locale: string;
  /** Counts of the last apply's text block, when there is one. */
  last: { complete: number; held: number; untranslated: number } | null;
}
