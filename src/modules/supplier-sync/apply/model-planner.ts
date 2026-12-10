import { Injectable } from '@nestjs/common';
import { validateOptionConfig } from '../../personalization/personalization-config.validator';
import { canonicalJson, isAllowedMediaUrl } from '../connectors/normalize.util';
import {
  APPLY_ISSUE_LEVEL,
  ARCHIVE_MISSING_COUNT,
  MAX_VARIANTS_PER_MODEL,
  PREVIEW_SAMPLE_VALUES,
  TEXT_FIELD_GROUPS,
  variantRef,
  type ApplyIssueCode,
  type FieldGroup,
  type ModelAction,
  type ShopProductStatus,
} from './apply.constants';
import {
  ApplyCollectionRules,
  ApplyPlanner,
  effectiveModelState,
  type AppliedProduct,
  type AppliedState,
  type ApplySettings,
  type LedgerModelUpdate,
  type LedgerModelView,
  type LedgerVariantView,
  type ModelPlan,
  type ModelSnapshot,
  type OptionConfig,
  type OptionRename,
  type PlanInput,
  type PlanIssue,
  type ProductManaged,
  type ShopProduct,
  type ShopVariant,
  type TextManaged,
  type VariantCreate,
  type VariantRef,
} from './apply.types';
import { categoryLinkIds } from './collection-rules';
import { appliedHash, fieldHash, isOwnWrite } from './hash';
import {
  brandOf,
  galleryUrls,
  isPresent,
  mapImages,
  mapProductCreate,
  mapTextCreate,
  mapVariantCreate,
  mpnOf,
  optionNamesOf,
  refsFit,
  wantsActive,
} from './model-mapper';
import {
  AXES,
  buildOptionSpec,
  buildOptionValues,
  emptyOptionValues,
  mergeOptionConfig,
  planRenames,
  readOptionConfig,
  renameInConfig,
  sortedVariants,
  sourceValue,
  storedValues,
  type Axis,
  type OptionValues,
} from './option-builder';
import { isReady, shouldPublish } from './readiness';
import { buildDescription, buildTitle } from './text';
import { overlayResolution } from './text-overlay';

// The one planner of dry run and apply (PHASE2-DESIGN 5). Pure: no database,
// no clock. It turns one ledger model, its variants and the shop rows read
// for it into a ModelPlan: the diff the writer executes, and the whole next
// value of SupplierModel.applied.
//
// A plan is a diff against the stored rows, so planning a model the import
// already wrote gives UNCHANGED with `write: false` (5.4).
//
// No issue, snapshot or message of this file names a price.

type Names = { color: string | null; size: string | null };

const issue = (
  code: ApplyIssueCode,
  ref: string,
  message: string,
  field?: string,
): PlanIssue => ({
  level: APPLY_ISSUE_LEVEL[code],
  code,
  ref,
  ...(field !== undefined ? { field } : {}),
  message,
});

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const sortedSet = (ids: Iterable<string>): string[] => [...new Set(ids)].sort();

/**
 * Phase 8 (a): the fixed text of the TEXT_UNTRANSLATED issue. Field names
 * and supplier codes only (counts for colours and sizes), never supplier
 * text.
 */
function untranslatedMessage(model: LedgerModelView, lang: string): string {
  const r = overlayResolution(model);
  const parts: string[] = [];
  if (r) {
    if (r.missing.fields.length) parts.push(r.missing.fields.join(', '));
    if (r.missing.colors.length) {
      parts.push(`${r.missing.colors.length} colour codes`);
    }
    if (r.missing.sizes.length) {
      parts.push(`${r.missing.sizes.length} size codes`);
    }
    if (r.not_target.length) {
      parts.push(`equal to the source text: ${r.not_target.join(', ')}`);
    }
  }
  const why = parts.length ? ` (missing: ${parts.join('; ')})` : '';
  return `The supplier has no complete text in the store's language${why}; the model is written in ${lang} as an unready draft`.slice(
    0,
    480,
  );
}

/**
 * Phase 8 (a): AppliedProduct.text_rev / text_origin of a product whose
 * text was just written from the overlay; {} otherwise.
 */
function textMark(
  model: LedgerModelView,
): Pick<AppliedProduct, 'text_rev' | 'text_origin'> {
  const r = overlayResolution(model);
  if (model.text_status !== 'complete' || !r) return {};
  return { text_rev: r.text.rev, text_origin: r.origin };
}

/** The stored text marks of a product, carried unchanged. */
function keptTextMark(
  old: AppliedProduct | null,
): Pick<AppliedProduct, 'text_rev' | 'text_origin'> {
  return {
    ...(old?.text_rev ? { text_rev: old.text_rev } : {}),
    ...(old?.text_origin ? { text_origin: old.text_origin } : {}),
  };
}

/** Null-prototype maps as plain objects (what is stored as JSON). */
const plainValues = (
  values: OptionValues,
): AppliedProduct['option_values'] => ({
  color: { ...values.color },
  size: { ...values.size },
});

function snapshotOf(shop: ShopProduct, names: Names): ModelSnapshot {
  return {
    title: shop.translation?.title ?? null,
    status: shop.status,
    variants: shop.variants.length,
    active_variants: shop.variants.filter((v) => v.is_active).length,
    colors: storedValues(shop.variant_option_config, names.color).slice(
      0,
      PREVIEW_SAMPLE_VALUES,
    ),
    sizes: storedValues(shop.variant_option_config, names.size).slice(
      0,
      PREVIEW_SAMPLE_VALUES,
    ),
    links: shop.link_ids.length,
  };
}

function emptyPlan(
  model: LedgerModelView,
  shop: ShopProduct | null,
  action: ModelAction,
): ModelPlan {
  return {
    supplier_code: model.supplier_code,
    action,
    write: false,
    product_id: shop?.id ?? null,
    variants: { create: [], activate: [], deactivate: [], relink: [] },
    links: { add: [], remove: [] },
    locks_new: [],
    ledger: {},
    issues: [],
    preview: { before: null, after: null },
  };
}

@Injectable()
export class ModelPlanner extends ApplyPlanner {
  constructor(private readonly rules: ApplyCollectionRules) {
    super();
  }

  plan(input: PlanInput): ModelPlan {
    const { model, shop, settings } = input;
    const code = model.supplier_code;
    const variants = sortedVariants(input.variants);
    const storedNames: Names = model.applied?.product?.option_names ?? {
      color: null,
      size: null,
    };
    const before = shop ? snapshotOf(shop, storedNames) : null;
    const skip = (
      reason: ApplyIssueCode,
      message: string | null,
    ): ModelPlan => {
      const plan = emptyPlan(model, shop, 'SKIP');
      plan.skip_reason = reason;
      if (message !== null) plan.issues.push(issue(reason, code, message));
      plan.preview = { before, after: before };
      return plan;
    };

    // The owner left the model out: nothing is read further, nothing written.
    if (effectiveModelState(model.state, model.applied) === 'EXCLUDED') {
      return skip('MODEL_EXCLUDED', null);
    }

    // The ledger names a product that is gone: the owner deleted it. It is
    // not made again; the model is marked excluded (5.2).
    if (model.product_id !== null && shop === null) {
      const plan = skip(
        'PRODUCT_DELETED_BY_OWNER',
        'The product of this model was deleted in the shop; the model is excluded and not imported again',
      );
      const applied: AppliedState = {
        v: 1,
        excluded: { reason: 'product_deleted', run_id: settings.scope.run_id },
        product: model.applied?.product ?? null,
      };
      plan.write = true;
      plan.ledger = {
        state: 'EXCLUDED',
        applied,
        applied_hash: appliedHash(applied),
      };
      return plan;
    }

    if (
      variants.length > MAX_VARIANTS_PER_MODEL ||
      !refsFit(settings.scope.connector_key, model, variants)
    ) {
      return skip(
        'MODEL_TOO_LARGE',
        `The model has ${variants.length} variants; the import writes at most ${MAX_VARIANTS_PER_MODEL} per model`,
      );
    }

    if (shop === null) {
      // A model the supplier no longer lists and that was never imported.
      if (!isPresent(model, settings)) {
        const plan = emptyPlan(model, null, 'UNCHANGED');
        return plan;
      }
      return this.planCreate(input, variants, skip);
    }
    return this.planUpdate(input, shop, variants, before!, skip);
  }

  // ---------------------------------------------------------------------------
  // First import (5.2)
  // ---------------------------------------------------------------------------

  private planCreate(
    input: PlanInput,
    variants: LedgerVariantView[],
    skip: (reason: ApplyIssueCode, message: string | null) => ModelPlan,
  ): ModelPlan {
    const { model, price } = input;
    const code = model.supplier_code;
    // Phase 8 (a): a model without complete target-language text is created
    // in the fallback language as an unready draft, or skipped (setting
    // `untranslated`). Without an overlay this is the phase 2 path.
    const untranslated =
      model.text_status === 'untranslated' &&
      typeof input.settings.text_lang_fallback === 'string' &&
      input.settings.text_lang_fallback !== '';
    if (untranslated && input.settings.untranslated === 'skip') {
      return skip('TEXT_UNTRANSLATED', null);
    }
    const settings: ApplySettings = untranslated
      ? { ...input.settings, text_lang: input.settings.text_lang_fallback! }
      : input.settings;
    const lang = settings.text_lang;
    const text = mapTextCreate(model, settings);
    if (text === null) {
      return skip(
        'TITLE_MISSING',
        'The model has no name in the text language; nothing is written',
      );
    }
    const plan = emptyPlan(model, null, 'CREATE');
    if (untranslated) {
      plan.issues.push(
        issue('TEXT_UNTRANSLATED', code, untranslatedMessage(model, lang)),
      );
    }
    const names = optionNamesOf(variants, settings.scope.primary_locale);
    const built = buildOptionValues({ variants, lang });
    this.optionIssues(plan, code, names, built.duplicates);

    const withImages = this.imagesWanted(settings);
    const spec = buildOptionSpec({
      variants,
      values: built.values,
      names,
      images: withImages ? settings : null,
    });
    const config = mergeOptionConfig(null, spec).config;
    if (validateOptionConfig(config).length > 0) {
      return skip(
        'OPTION_CONFIG_INVALID',
        'The option config built for the model did not pass the check; nothing is written',
      );
    }

    const creates = variants.map((variant) =>
      mapVariantCreate({
        variant,
        settings,
        price,
        names,
        values: built.values,
      }),
    );
    const wanted = this.rules.wantedLinks(model, input.collections);
    plan.issues.push(...wanted.issues);
    const primary = categoryLinkIds(model, input.collections)[0] ?? null;

    plan.write = true;
    plan.product = {
      create: mapProductCreate({
        model,
        settings,
        price,
        option_config: config,
        primary_creator_category_id: primary,
      }),
    };
    plan.text = { create: text };
    plan.variants.create = creates;
    plan.links.add = [...wanted.ids];

    let imageMode: AppliedProduct['image_mode'] = 'none';
    if (withImages) {
      const gallery = galleryUrls(model, settings);
      if (gallery.refused > 0) {
        plan.issues.push(this.imageRefused(code, gallery.refused));
      }
      plan.images = {
        create: mapImages(gallery.urls, {
          first_sort_order: 0,
          feature_first: true,
        }),
        remove_ids: [],
      };
      imageMode = 'supplier_url';
    }

    const active = creates.filter((v) => v.is_active).length;
    const product: AppliedProduct = {
      text_lang: lang,
      fields: {
        title: fieldHash(text.title),
        description: fieldHash(text.description),
        brand: fieldHash(plan.product.create!.brand),
        mpn: fieldHash(plan.product.create!.mpn),
      },
      status: 'DRAFT',
      status_before_archive: null,
      archived: null,
      option_names: names,
      option_values: plainValues(built.values),
      links: sortedSet(wanted.ids),
      links_dropped: [],
      image_mode: imageMode,
      no_active_runs:
        active === 0 && settings.archive_allowed
          ? [settings.ledger_run_id]
          : [],
      translated: false,
      ...textMark(model),
    };
    const applied: AppliedState = { v: 1, excluded: null, product };
    plan.ledger = { applied, applied_hash: appliedHash(applied) };
    plan.preview = {
      before: null,
      after: {
        title: text.title,
        status: 'DRAFT',
        variants: creates.length,
        active_variants: active,
        colors: (spec.color?.values ?? []).slice(0, PREVIEW_SAMPLE_VALUES),
        sizes: (spec.size?.values ?? []).slice(0, PREVIEW_SAMPLE_VALUES),
        links: wanted.ids.length,
      },
    };
    return plan;
  }

  // ---------------------------------------------------------------------------
  // A later run of an imported model (5.3, 8, 12)
  // ---------------------------------------------------------------------------

  private planUpdate(
    input: PlanInput,
    shop: ShopProduct,
    variants: LedgerVariantView[],
    before: ModelSnapshot,
    skip: (reason: ApplyIssueCode, message: string | null) => ModelPlan,
  ): ModelPlan {
    const { model, price, settings } = input;
    const code = model.supplier_code;
    const key = settings.scope.connector_key;
    const present = isPresent(model, settings);
    const old = model.applied?.product ?? null;
    const plan = emptyPlan(model, shop, 'UPDATE');
    const locksClear: FieldGroup[] = [];
    let ledgerState: LedgerModelUpdate['state'];

    // -- Language ------------------------------------------------------------
    // The text language of a model changes only when the run's language has
    // a name for it; then its option values are renamed and its text is
    // refreshed (where the owner did not edit).
    //
    // Phase 8 (a): only a model whose target text is complete moves to the
    // target language. An 'untranslated' model stays in its language (an
    // adopted one takes the fallback language); a 'held' one keeps the text
    // it has (never back to the source language).
    const status = model.text_status;
    const fallback =
      status === 'untranslated' && settings.text_lang_fallback
        ? settings.text_lang_fallback
        : null;
    const langChanged =
      old !== null &&
      present &&
      status !== 'untranslated' &&
      status !== 'held' &&
      old.text_lang !== settings.text_lang &&
      buildTitle(model, settings.text_lang) !== null;
    const lang =
      old === null
        ? (fallback ?? settings.text_lang)
        : langChanged
          ? settings.text_lang
          : old.text_lang;
    if (status === 'held' && present) {
      plan.issues.push(
        issue(
          'TRANSLATION_PENDING',
          code,
          "A field of the model has no usable text in the store's language; the product keeps its current text",
        ),
      );
    } else if (
      fallback !== null &&
      present &&
      (old === null || settings.options.refresh_text) &&
      lang === fallback
    ) {
      plan.issues.push(
        issue('TEXT_UNTRANSLATED', code, untranslatedMessage(model, lang)),
      );
    }

    // -- Option names and values -----------------------------------------------
    const canonical = optionNamesOf(variants, settings.scope.primary_locale);
    const byRef = new Map<string, ShopVariant>();
    for (const v of shop.variants) {
      if (v.external_ref && !byRef.has(v.external_ref)) {
        byRef.set(v.external_ref, v);
      }
    }
    const shopOf = (v: LedgerVariantView): ShopVariant | undefined =>
      byRef.get(variantRef(key, v.supplier_sku));
    // The name each option has on the product today: the recorded one, or
    // the one the owner renamed it to. An option that can no longer be told
    // is never guessed: a second option beside the owner's would be written.
    const names = this.currentNames(old, canonical, shop, variants, shopOf);
    if (names === null) {
      return skip(
        'OPTION_CONFIG_INVALID',
        'An option of the product was renamed or removed in the shop and can no longer be matched; the import does not change the product',
      );
    }

    let values = this.knownValues(old, names, variants, shopOf);
    let renames: OptionRename[] = [];
    let config: unknown = shop.variant_option_config;
    if (langChanged) {
      const fresh = buildOptionValues({ variants, lang });
      // A code without a name in the new language keeps the value it has: a
      // rename never turns a name into a bare supplier code.
      for (const axis of AXES) {
        for (const valueCode of Object.keys(fresh.values[axis])) {
          if (sourceValue(variants, axis, valueCode, lang) === null) {
            delete fresh.values[axis][valueCode];
          }
        }
      }
      // Phase 8 (a), with an overlay only: a value the owner renamed in the
      // shop (it no longer equals what the import recorded for its code)
      // is kept as the owner's (PHASE8-DESIGN 7.4).
      if (status !== undefined) {
        for (const axis of AXES) {
          const recorded = old?.option_values[axis] ?? {};
          let kept = 0;
          for (const valueCode of Object.keys(fresh.values[axis])) {
            if (
              !Object.hasOwn(values[axis], valueCode) ||
              !Object.hasOwn(recorded, valueCode) ||
              recorded[valueCode] !== values[axis][valueCode]
            ) {
              if (Object.hasOwn(values[axis], valueCode)) kept += 1;
              delete fresh.values[axis][valueCode];
            }
          }
          if (kept > 0) {
            plan.issues.push(
              issue(
                'FIELD_LOCKED',
                code,
                `${kept} ${axis} values were renamed in the shop and are not renamed by the import`,
                axis,
              ),
            );
          }
        }
      }
      const renamed = planRenames({
        names,
        before: values,
        after: fresh.values,
        stored: {
          color: storedValues(config, names.color),
          size: storedValues(config, names.size),
        },
      });
      renames = renamed.renames;
      values = renamed.values;
      if (renames.length) config = renameInConfig(config, renames);
    }
    const withImages = present && this.imagesWanted(settings);
    let nextConfig: OptionConfig | null = null;
    if (present) {
      const built = buildOptionValues({
        variants,
        lang,
        known: values,
        taken: {
          color: storedValues(config, names.color),
          size: storedValues(config, names.size),
        },
      });
      values = built.values;
      this.optionIssues(plan, code, names, built.duplicates, old === null);
      const spec = buildOptionSpec({
        variants,
        values,
        names,
        images: withImages ? settings : null,
      });
      const merged =
        spec.color || spec.size ? mergeOptionConfig(config, spec) : null;
      if (
        merged &&
        canonicalJson(merged.config) !==
          canonicalJson(shop.variant_option_config ?? null)
      ) {
        if (validateOptionConfig(merged.config).length > 0) {
          return skip(
            'OPTION_CONFIG_INVALID',
            'The option config of the product did not pass the check after the merge; nothing is written',
          );
        }
        nextConfig = merged.config;
      }
    }

    // -- Variants --------------------------------------------------------------
    const creates: VariantCreate[] = [];
    const activate: VariantRef[] = [];
    const deactivate: VariantRef[] = [];
    const relink: VariantRef[] = [];
    /** is_active of every shop variant after the plan, by id. */
    const activeAfter = new Map<string, boolean>(
      shop.variants.map((v) => [v.id, v.is_active]),
    );
    let wantActiveCount = 0;
    let recreated = 0;
    let unlinked = 0;
    // Options of the shop variants that carry no reference (made in the
    // shop, for example by a dashboard save that replaced the rows).
    const unreferenced = new Set<string>();
    for (const v of shop.variants) {
      if (!v.external_ref && isObject(v.options)) {
        unreferenced.add(canonicalJson(v.options));
      }
    }
    for (const variant of variants) {
      const want = wantsActive(variant, settings, price);
      if (want) wantActiveCount += 1;
      const row = shopOf(variant);
      if (!row) {
        // New at the supplier, or removed by a dashboard save. A model the
        // supplier no longer lists gets no new row.
        if (!present) continue;
        const create = mapVariantCreate({
          variant,
          settings,
          price,
          names,
          values,
        });
        // The shop already holds a row with exactly these options and no
        // reference: a second row would double the variant.
        if (
          Object.keys(create.options).length > 0 &&
          unreferenced.has(canonicalJson(create.options))
        ) {
          unlinked += 1;
          continue;
        }
        if (create.recreated) recreated += 1;
        creates.push(create);
        continue;
      }
      const ref: VariantRef = {
        variant_id: row.id,
        supplier_sku: variant.supplier_sku,
      };
      if (variant.variant_id !== row.id) relink.push(ref);
      // The read is not comparable with the one before it (R1): a row it
      // did not see says nothing, the variant stays as it is.
      if (!settings.absence_trusted && !isPresent(variant, settings)) continue;
      if (want && !row.is_active) {
        // Back at the supplier: active again only when the import switched it
        // off. An owner's own deactivation is kept.
        if (variant.sync_deactivated === true) {
          activate.push(ref);
          activeAfter.set(row.id, true);
        }
      } else if (want && row.is_active) {
        // The owner switched it on again: only the import's mark is cleared.
        if (variant.sync_deactivated === true) activate.push(ref);
      } else if (!want && row.is_active) {
        deactivate.push(ref);
        activeAfter.set(row.id, false);
      }
    }
    if (recreated > 0) {
      plan.issues.push(
        issue(
          'VARIANT_RECREATED',
          code,
          `${recreated} variants that were removed in the shop are created again`,
        ),
      );
    }
    if (unlinked > 0) {
      plan.issues.push(
        issue(
          'VARIANT_UNLINKED',
          code,
          `${unlinked} variants exist in the shop with the same options but without the reference of the import; they are not created again`,
        ),
      );
    }
    const activeCount =
      [...activeAfter.values()].filter(Boolean).length +
      creates.filter((v) => v.is_active).length;

    // -- Text, brand and mpn (5.3) ------------------------------------------------
    const fields: AppliedProduct['fields'] = { ...(old?.fields ?? {}) };
    const productSet: Partial<ProductManaged> = {};
    const textSet: Partial<TextManaged> = {};
    const refresh =
      present &&
      status !== 'held' &&
      (settings.options.refresh_text || langChanged);
    const wantedText: Record<
      (typeof TEXT_FIELD_GROUPS)[number],
      string | null
    > = {
      title: buildTitle(model, lang),
      description: buildDescription(model, lang, settings.scope.primary_locale),
      brand: brandOf(model),
      mpn: mpnOf(model),
    };
    const storedText: Record<
      (typeof TEXT_FIELD_GROUPS)[number],
      string | null | undefined
    > = {
      title: shop.translation?.title,
      description: shop.translation?.description,
      brand: shop.brand,
      mpn: shop.mpn,
    };
    for (const group of TEXT_FIELD_GROUPS) {
      const isText = group === 'title' || group === 'description';
      const wanted = wantedText[group];
      if (old === null) {
        // Adopted product: what the import WOULD write is recorded, so a
        // different stored value reads as the owner's on a later refresh.
        // Also without a translation row or a model name: a missing hash
        // would later read as "released" and let the owner's text be
        // overwritten.
        fields[group] = fieldHash(wanted);
        continue;
      }
      // Without the primary-locale translation there is no text to manage.
      if (isText && shop.translation === null) continue;
      // A model without a name in the language keeps the title it has.
      if (group === 'title' && wanted === null) continue;
      const stored = storedText[group] ?? null;
      const same = (stored ?? '') === (wanted ?? '');
      if (!refresh) continue;
      const locked = model.locks?.[group] !== undefined;
      if (locked) {
        // The owner's value equals the supplier's again: the lock is dropped.
        if (same) {
          locksClear.push(group);
          fields[group] = fieldHash(wanted);
        }
        continue;
      }
      // No recorded hash: the group was released for the import to write.
      const own =
        fields[group] === undefined || isOwnWrite(stored, fields[group]);
      if (same) {
        fields[group] = fieldHash(wanted);
      } else if (own) {
        if (group === 'title') textSet.title = wanted!;
        else if (group === 'description') textSet.description = wanted ?? '';
        else productSet[group] = wanted;
        fields[group] = fieldHash(wanted);
      } else {
        plan.locks_new.push(group);
        plan.issues.push(
          issue(
            'FIELD_LOCKED',
            code,
            'The field was edited in the shop and is not overwritten',
            group,
          ),
        );
      }
    }

    // -- Links (3.6) -------------------------------------------------------------
    const has = new Set(shop.link_ids);
    let links = sortedSet((old?.links ?? []).filter((id) => has.has(id)));
    let dropped = sortedSet(old?.links_dropped ?? []);
    if (present) {
      const wanted = this.rules.wantedLinks(model, input.collections);
      plan.issues.push(...wanted.issues);
      // An import link the owner removed is remembered and never added again.
      dropped = sortedSet([
        ...dropped,
        ...(old?.links ?? []).filter((id) => !has.has(id)),
      ]);
      const want = new Set(wanted.ids);
      const add = wanted.ids.filter(
        (id) => !has.has(id) && !dropped.includes(id),
      );
      // Only a link the import added itself is ever removed.
      const remove = links.filter((id) => !want.has(id));
      plan.links = { add, remove };
      links = sortedSet([...links.filter((id) => want.has(id)), ...add]);
    }

    // -- Images (7) ---------------------------------------------------------------
    let imageMode: AppliedProduct['image_mode'] = old?.image_mode ?? 'none';
    if (withImages) {
      const gallery = galleryUrls(model, settings);
      if (gallery.refused > 0) {
        plan.issues.push(this.imageRefused(code, gallery.refused));
      }
      const stored = new Set(shop.images.map((i) => i.url));
      const add = gallery.urls.filter((url) => !stored.has(url));
      // An image row on a supplier media host is the import's; any other
      // image is the owner's and is never touched.
      const remove = shop.images
        .filter(
          (i) =>
            i.variant_id === null &&
            isAllowedMediaUrl(i.url, settings.media_host_suffixes) &&
            !gallery.urls.includes(i.url),
        )
        .map((i) => i.id);
      if (add.length || remove.length) {
        const last = shop.images.reduce(
          (n, i) => Math.max(n, i.sort_order),
          -1,
        );
        plan.images = {
          create: mapImages(add, {
            first_sort_order: last + 1,
            feature_first: shop.images.length === 0,
          }),
          remove_ids: remove,
        };
      }
      imageMode = 'supplier_url';
    }

    // -- Status: archive, restore, publish, owner's status (8, 12) ---------------
    let appliedStatus: ShopProductStatus = old?.status ?? shop.status;
    let statusBefore = old?.status_before_archive ?? null;
    let archived = old?.archived ?? null;
    let noActiveRuns = [...(old?.no_active_runs ?? [])];
    const supplierOffersNone = wantActiveCount === 0 && activeCount === 0;
    if (!supplierOffersNone) noActiveRuns = [];
    else if (settings.archive_allowed && archived === null) {
      noActiveRuns = [
        ...noActiveRuns.filter((id) => id !== settings.ledger_run_id),
        settings.ledger_run_id,
      ].slice(-ARCHIVE_MISSING_COUNT);
    }

    if (archived === null && settings.archive_allowed) {
      const reason =
        !present &&
        model.state === 'MISSING' &&
        model.missing_count >= ARCHIVE_MISSING_COUNT
          ? ('missing' as const)
          : supplierOffersNone && noActiveRuns.length >= ARCHIVE_MISSING_COUNT
            ? ('no_active_variant' as const)
            : null;
      if (reason !== null) {
        // Also over a status the owner set: a model the supplier no longer
        // sells must not be requested.
        statusBefore = shop.status;
        if (shop.status !== 'ARCHIVED') productSet.status = 'ARCHIVED';
        appliedStatus = 'ARCHIVED';
        archived = { reason, run_id: settings.scope.run_id };
        ledgerState = 'ARCHIVED';
        plan.action = 'ARCHIVE';
        plan.issues.push(
          issue(
            'MODEL_ARCHIVED',
            code,
            reason === 'missing'
              ? 'The supplier no longer lists the model; its product is archived'
              : 'No variant of the model can be ordered any more; its product is archived',
          ),
        );
      }
    } else if (
      archived !== null &&
      present &&
      (archived.reason === 'missing' || activeCount > 0)
    ) {
      // Back at the supplier. The status goes back to the remembered one
      // only while the product is still as the import archived it.
      // `publish` stays unset: that flag is the publish pass of section 8,
      // which the writer does not run in phase 2. A restore only puts back a
      // status the product already had.
      if (shop.status === 'ARCHIVED') {
        const to = statusBefore ?? 'DRAFT';
        if (to !== 'ARCHIVED') productSet.status = to;
        appliedStatus = to;
      }
      statusBefore = null;
      archived = null;
      noActiveRuns = [];
      ledgerState = 'ACTIVE';
      plan.action = 'RESTORE';
      plan.issues.push(
        issue(
          'MODEL_RESTORED',
          code,
          'The supplier lists the model again; its product is restored',
        ),
      );
    }

    const statusLocked = model.locks?.status !== undefined;
    const title = textSet.title ?? shop.translation?.title ?? '';
    const ready = isReady({
      has_title: title.trim() !== '',
      has_color_option: names.color !== null,
      has_size_option: names.size !== null,
      base_price: shop.base_price,
      variants: [
        ...shop.variants.map((v) => ({
          is_active: activeAfter.get(v.id) ?? v.is_active,
          price_adjustment: v.price_adjustment,
        })),
        ...creates.map((v) => ({
          is_active: v.is_active,
          price_adjustment: v.price_adjustment,
        })),
      ],
      text_lang_is_primary:
        settings.text_lang_is_primary && lang === settings.text_lang,
      translated: old?.translated ?? false,
    });
    // Publishing needs a price the import itself resolved: a price the owner
    // typed on a draft never makes the import publish. Phase 2 binds no
    // price resolver, so nothing is published here (design 8).
    if (
      present &&
      price.priced &&
      productSet.status === undefined &&
      shouldPublish({
        publish: settings.options.publish,
        ready,
        stored_status: shop.status,
        applied_status: appliedStatus,
        status_locked: statusLocked,
        archived: archived !== null,
      })
    ) {
      productSet.status = 'PUBLISHED';
      appliedStatus = 'PUBLISHED';
      plan.publish = true;
    }
    // A stored status that is not the import's is the owner's: recorded once.
    const statusAfter = productSet.status ?? shop.status;
    if (statusAfter !== appliedStatus) {
      if (!statusLocked) {
        plan.locks_new.push('status');
        plan.issues.push(
          issue(
            'FIELD_LOCKED',
            code,
            'The status was set in the shop and is not changed by the import',
            'status',
          ),
        );
      }
    } else if (statusLocked) locksClear.push('status');

    // -- The next applied state, the action -------------------------------------
    const product: AppliedProduct = {
      text_lang: lang,
      fields,
      status: appliedStatus,
      status_before_archive: statusBefore,
      archived,
      option_names: names,
      option_values: plainValues(values),
      links,
      links_dropped: dropped,
      image_mode: imageMode,
      no_active_runs: noActiveRuns,
      translated: old?.translated ?? false,
      // Phase 8 (a): the revision of the target text, recorded when that
      // text was (re)written or first adopted; carried unchanged otherwise.
      ...(lang === settings.text_lang && (old === null || refresh)
        ? { ...keptTextMark(old), ...textMark(model) }
        : keptTextMark(old)),
    };
    const applied: AppliedState = { v: 1, excluded: null, product };

    if (Object.keys(productSet).length) plan.product = { set: productSet };
    if (Object.keys(textSet).length) plan.text = { set: textSet };
    plan.variants = { create: creates, activate, deactivate, relink };
    if (nextConfig !== null) plan.option_config = nextConfig;
    if (renames.length) plan.option_renames = renames;

    const shopWrite =
      plan.product !== undefined ||
      plan.text !== undefined ||
      creates.length > 0 ||
      activate.length > 0 ||
      deactivate.length > 0 ||
      nextConfig !== null ||
      renames.length > 0 ||
      plan.images !== undefined ||
      plan.links.add.length > 0 ||
      plan.links.remove.length > 0;
    const ledgerWrite =
      relink.length > 0 ||
      // Adoption: the ledger does not point at the product yet.
      model.product_id !== shop.id ||
      ledgerState !== undefined ||
      plan.locks_new.length > 0 ||
      locksClear.length > 0 ||
      canonicalJson(applied) !== canonicalJson(model.applied);
    plan.write = shopWrite || ledgerWrite;
    if (!plan.write) plan.action = 'UNCHANGED';
    else {
      plan.ledger = {
        ...(ledgerState !== undefined ? { state: ledgerState } : {}),
        applied,
        applied_hash: appliedHash(applied),
        ...(locksClear.length ? { locks_clear: locksClear } : {}),
      };
    }

    const after: ModelSnapshot = {
      title: textSet.title ?? before.title,
      status: statusAfter,
      variants: shop.variants.length + creates.length,
      active_variants: activeCount,
      colors: storedValues(nextConfig ?? config, names.color).slice(
        0,
        PREVIEW_SAMPLE_VALUES,
      ),
      sizes: storedValues(nextConfig ?? config, names.size).slice(
        0,
        PREVIEW_SAMPLE_VALUES,
      ),
      links:
        shop.link_ids.length + plan.links.add.length - plan.links.remove.length,
    };
    plan.preview = { before: snapshotOf(shop, names), after };
    return plan;
  }

  // ---------------------------------------------------------------------------

  /** Supplier image addresses are written only when the limits passed in code. */
  private imagesWanted(settings: ApplySettings): boolean {
    return (
      settings.images_allowed && settings.options.image_mode === 'supplier_url'
    );
  }

  private imageRefused(code: string, count: number): PlanIssue {
    return issue(
      'IMAGE_REFUSED',
      code,
      `${count} image addresses were left out (not https on a supplier media host)`,
    );
  }

  private optionIssues(
    plan: ModelPlan,
    code: string,
    names: Names,
    duplicates: { color: string[]; size: string[] },
    withMissing = true,
  ): void {
    for (const axis of AXES) {
      if (duplicates[axis].length > 0) {
        plan.issues.push(
          issue(
            'COLOR_NAME_DUPLICATE',
            code,
            `${duplicates[axis].length} ${axis} codes share a name; the code was appended to the value`,
            axis,
          ),
        );
      }
      if (withMissing && names[axis] === null) {
        plan.issues.push(
          issue(
            'OPTION_MISSING',
            code,
            `The model has no ${axis} codes; the product has no ${axis} option`,
            axis,
          ),
        );
      }
    }
  }

  /**
   * The option names of the product as they are today, per axis; null when
   * an option the import wrote can no longer be told.
   *
   * The recorded name is kept while the stored config still has an entry of
   * that name, or a variant still carries it, or no variant row is left to
   * look at (a missing entry is then added again, as before). Otherwise the
   * owner renamed the option in the shop: it is followed to the one config
   * entry under which every variant still carries the value the import
   * recorded for its code.
   */
  private currentNames(
    old: AppliedProduct | null,
    canonical: Names,
    shop: ShopProduct,
    variants: readonly LedgerVariantView[],
    shopOf: (v: LedgerVariantView) => ShopVariant | undefined,
  ): Names | null {
    const names: Names = {
      color: old?.option_names.color ?? canonical.color,
      size: old?.option_names.size ?? canonical.size,
    };
    if (old === null) return names;
    const entries = readOptionConfig(shop.variant_option_config).map(
      (e) => e.name,
    );
    for (const axis of AXES) {
      const recorded = old.option_names[axis];
      if (recorded === null || entries.includes(recorded)) continue;
      const rows: { code: string; options: Record<string, unknown> }[] = [];
      for (const variant of variants) {
        const row = shopOf(variant);
        const axisCode = this.codeOf(variant, axis);
        if (axisCode === null || !row || !isObject(row.options)) continue;
        rows.push({ code: axisCode, options: row.options });
      }
      if (
        rows.length === 0 ||
        rows.some((r) => Object.hasOwn(r.options, recorded))
      ) {
        continue;
      }
      const known = old.option_values[axis] ?? {};
      const judged = rows.filter((r) => Object.hasOwn(known, r.code));
      const other = axis === 'color' ? names.size : old.option_names.color;
      const followed = entries.filter(
        (name) =>
          name !== other &&
          name !== names.color &&
          judged.length > 0 &&
          judged.every(
            (r) =>
              Object.hasOwn(r.options, name) &&
              r.options[name] === known[r.code],
          ),
      );
      if (followed.length !== 1) return null;
      names[axis] = followed[0];
    }
    return names;
  }

  /**
   * The value each supplier code has today: what the import recorded, or,
   * when every shop variant of a code carries one other value (the owner
   * renamed it, or the ledger lost its record), that value.
   */
  private knownValues(
    old: AppliedProduct | null,
    names: Names,
    variants: readonly LedgerVariantView[],
    shopOf: (v: LedgerVariantView) => ShopVariant | undefined,
  ): OptionValues {
    const values = emptyOptionValues();
    for (const axis of AXES) {
      for (const [code, value] of Object.entries(
        old?.option_values[axis] ?? {},
      )) {
        values[axis][code] = value;
      }
      const name = names[axis];
      if (name === null) continue;
      const seen = new Map<string, Set<string>>();
      for (const variant of variants) {
        const codeOf = this.codeOf(variant, axis);
        const row = shopOf(variant);
        if (codeOf === null || !row || !isObject(row.options)) continue;
        if (!Object.hasOwn(row.options, name)) continue;
        const value = row.options[name];
        if (typeof value !== 'string' || value === '') continue;
        if (!seen.has(codeOf)) seen.set(codeOf, new Set());
        seen.get(codeOf)!.add(value);
      }
      for (const [code, set] of seen) {
        if (set.size === 1) values[axis][code] = [...set][0];
      }
    }
    return values;
  }

  private codeOf(variant: LedgerVariantView, axis: Axis): string | null {
    const code = axis === 'color' ? variant.color_code : variant.size_code;
    return typeof code === 'string' && code !== '' ? code : null;
  }
}
