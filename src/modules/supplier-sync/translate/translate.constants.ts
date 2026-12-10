import type { IssueLevel } from '../supplier-sync.constants';

// Constants of phase 8, branch (a) ONLY (plans/namez-business/PHASE8-DESIGN.md,
// section 2; PROBE-FINDINGS.md, phase 8): the supplier answers `sv-SE` with
// its own Swedish text, which is read as a second source language. No
// machine translation, no provider, no key, no run kind TRANSLATE, no table.

/** The target language the supplier is asked in (the connector's code). */
export const TEXT_TARGET_LANG_DEFAULT = 'sv-SE';
/** The fallback (source) language. */
export const TEXT_SOURCE_LANG_DEFAULT = 'en-GB';

/**
 * "Really in the target language" test (section 2): a supplier field in the
 * target language counts only when it is not empty and, for a text of this
 * many words or more, is not equal to the same field in the source language
 * after normalisation (NFC, trimmed, inner white space collapsed, lower
 * case). Shorter texts (colour names, sizes, "Polyester") may equal.
 */
export const REALLY_TARGET_MIN_WORDS = 6;

/** Fields of a model the resolver decides per field. The model name is never one of them. */
export const TEXT_MODEL_FIELDS = [
  'description',
  'composition',
  'family',
  'gender',
] as const;
export type TextModelField = (typeof TEXT_MODEL_FIELDS)[number];
/** Fields of a variant (option values). */
export const TEXT_VARIANT_FIELDS = ['color_src', 'size'] as const;
export type TextVariantField = (typeof TEXT_VARIANT_FIELDS)[number];

/** Revision tag of the resolver rules (part of ResolvedModelText.rev). */
// 'a2': curated term overrides (translate/term-overrides.ts).
export const TEXT_RESOLVER_REV = 'a2';

/** Issue codes of the overlay and the term pass (stored with the run's issues). */
export const TEXT_ISSUE_CODES = [
  // A field in the target language equals the source text: treated as absent.
  'TEXT_NOT_TARGET',
  // One colour or size code has several target names across the
  // connection's models: the most frequent is used for every model.
  'TERM_NAME_VARIES',
  // A colour or size code has no target name anywhere: the model stays
  // untranslated (or held).
  'TERM_MISSING',
] as const;
export type TextIssueCode = (typeof TEXT_ISSUE_CODES)[number];

export const TEXT_ISSUE_LEVEL: Readonly<Record<TextIssueCode, IssueLevel>> = {
  TEXT_NOT_TARGET: 'INFO',
  TERM_NAME_VARIES: 'INFO',
  TERM_MISSING: 'WARN',
};

/** Report key of the text block in an apply report. */
export const REPORT_KEY_TEXT = 'text';
