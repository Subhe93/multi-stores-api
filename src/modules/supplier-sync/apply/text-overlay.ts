import { resolveModel, termFor } from '../translate/resolver';
import type {
  ResolveModelResult,
  TextOverlayInput,
  TextOverlayResult,
} from '../translate/translate.types';
import type {
  LedgerModelText,
  LedgerModelView,
  LedgerVariantText,
  LedgerVariantView,
  TextOverlayStatus,
} from './apply.types';

// Phase 8, branch (a): the stage B overlay (plans/namez-business/
// PHASE8-DESIGN.md, section 7.1). Pure: no database, no clock.
//
// Before the planner sees a batch, the supplier's own target-language text
// is resolved per model (translate/resolver.ts) and laid over the ledger
// view as `raw.text[target]`. The planner's existing language path then
// does the rest. Each model gets a `text_status`:
//
//   complete      every field has a usable target value: `raw.text[target]`
//                 is replaced by the resolved text, every variant gets the
//                 connection-wide colour / size name;
//   held          the product is already in the target language but a field
//                 is not usable now: the stored text stays (never back to
//                 the source language); variants still get the names that
//                 exist, so a new colour of the model is named in the target;
//   untranslated  no complete target text and the product (if any) is not in
//                 the target language: `raw.text[target]` is removed from the
//                 model and its variants, so nothing partial is written; the
//                 planner uses the fallback language.
//
// The input views are not changed: changed views are new objects.

/** The resolution of each overlaid view (read by the planner for text_rev / text_origin). */
const RESOLVED = new WeakMap<LedgerModelView, ResolveModelResult>();

/** The resolution the overlay made for this view; undefined when no overlay ran. */
export function overlayResolution(
  view: LedgerModelView,
): ResolveModelResult | undefined {
  return RESOLVED.get(view);
}

type TextMap<T> = Record<string, T | undefined>;

function withoutLang<T>(
  text: TextMap<T> | undefined,
  lang: string,
): TextMap<T> {
  const out: TextMap<T> = {};
  if (!text || typeof text !== 'object') return out;
  for (const [key, value] of Object.entries(text)) {
    if (key !== lang) out[key] = value;
  }
  return out;
}

function withLang<T>(
  text: TextMap<T> | undefined,
  lang: string,
  value: T,
): TextMap<T> {
  const out = withoutLang(text, lang);
  out[lang] = value;
  return out;
}

const codeOf = (v: string | null): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

/** A variant view with the target names of its colour and size codes. */
function namedVariant(
  v: LedgerVariantView,
  resolved: ResolveModelResult,
  all: readonly LedgerVariantView[],
  input: TextOverlayInput,
): LedgerVariantView {
  const { target_lang: target, source_lang: source } = input.queued;
  const existing = v.raw?.text?.[target];
  const entry: LedgerVariantText = {
    ...(existing && typeof existing === 'object' ? existing : {}),
  };
  const color = codeOf(v.color_code);
  if (color !== null) {
    const name = Object.hasOwn(resolved.text.colors, color)
      ? resolved.text.colors[color]
      : termFor(
          'color',
          color,
          all,
          input.terms,
          target,
          source,
          input.overrides,
        );
    if (name !== null) entry.color_src = name;
  }
  const size = codeOf(v.size_code);
  if (size !== null) {
    const name = Object.hasOwn(resolved.text.sizes, size)
      ? resolved.text.sizes[size]
      : termFor(
          'size',
          size,
          all,
          input.terms,
          target,
          source,
          input.overrides,
        );
    if (name !== null) entry.size = name;
  }
  return {
    ...v,
    raw: { ...v.raw, text: withLang(v.raw?.text, target, entry) },
  };
}

/**
 * Lays the resolved target-language text over a batch of ledger views
 * (design section 7.1, branch (a)).
 */
export function overlayText(input: TextOverlayInput): TextOverlayResult {
  const { source_lang: source, target_lang: target } = input.queued;
  const models: LedgerModelView[] = [];
  const variants = new Map<string, LedgerVariantView[]>();
  const resolved = new Map<string, ResolveModelResult>();
  const counts = { complete: 0, held: 0, untranslated: 0 };

  for (const model of input.models) {
    const code = model.supplier_code;
    const all = input.variants.get(code) ?? [];
    const active = all.filter((v) => v.state === 'ACTIVE');
    const result = resolveModel({
      model,
      variants: active,
      terms: input.terms,
      source_lang: source,
      target_lang: target,
      overrides: input.overrides ?? null,
    });
    resolved.set(code, result);
    const already = model.applied?.product?.text_lang === target;
    const status: TextOverlayStatus = result.complete
      ? 'complete'
      : already
        ? 'held'
        : 'untranslated';
    counts[status] += 1;

    let view: LedgerModelView;
    let views: LedgerVariantView[];
    if (status === 'untranslated') {
      view = {
        ...model,
        raw: { ...model.raw, text: withoutLang(model.raw?.text, target) },
        text_status: status,
      };
      views = all.map((v) => ({
        ...v,
        raw: { ...v.raw, text: withoutLang(v.raw?.text, target) },
      }));
    } else {
      if (status === 'complete') {
        const t = result.text;
        const text: LedgerModelText = {
          title_src: t.title_src,
          family: t.family,
          gender: t.gender,
          description: t.description,
          composition: t.composition,
        };
        view = {
          ...model,
          raw: { ...model.raw, text: withLang(model.raw?.text, target, text) },
          text_status: status,
        };
      } else {
        view = { ...model, text_status: status };
      }
      views = all.map((v) => namedVariant(v, result, all, input));
    }
    RESOLVED.set(view, result);
    models.push(view);
    variants.set(code, views);
  }
  return { models, variants, resolved, counts };
}
