/**
 * M177 one-off content fix (Namez, 2026-12): one delivery figure everywhere
 * for store `namez-se`: 3–7 working days, and no visible mention of
 * PRODUCTION time. Round 1: Swedish (locale `sv`) content. Round 2: the
 * Swedish store text in theme_config and the en / ar / fr / de texts (German
 * keeps its own figures; only its production sentence goes).
 * "Tillverkas i Sverige" texts are not touched.
 *
 * README
 * ------
 * Run on the server from the API directory, after a build (dist/ provides the
 * publish helpers), with the production environment loaded:
 *
 *   cd <api dir>; set -a; . ./.env; set +a
 *   node scripts/ops/namez-delivery-time-unify.js                      (dry run)
 *   node scripts/ops/namez-delivery-time-unify.js --apply              (write + publish)
 *
 * Options:
 *   --backup-dir=<dir>         where the JSON backup goes (see
 *                              scripts/ops/backup-dir.js). The dry run already
 *                              stops when it cannot be written.
 *   --publish-draft-changes    allow --apply when the working draft of a
 *                              builder page to publish already differs from
 *                              its published version (those unpublished
 *                              builder edits go live as well)
 *
 * The script never prints DATABASE_URL, STOREFRONT_URL or REVALIDATE_SECRET.
 * Its output holds public store texts only: no personal data, no credentials.
 *
 * What it changes (see TARGETS below: fixed row ids, one sentence each)
 * ---------------
 *   - ProductTranslation.description, ProductFaqTranslation.answer,
 *     StaticPageTranslation.content: the matched sentence(s) only.
 *   - PageSectionTranslation.content (home + footer builder pages): string
 *     values of the JSON only; every other value is kept.
 *   - ShippingMethod.name and translations.sv / translations.en: the display
 *     name only. Costs, days fields and other translation keys are not touched.
 *
 * Every row is checked to belong to the store (through its relations) and,
 * for translation rows, to be locale `sv`; a row that fails is skipped with
 * a message. Matching tolerates "-", "–" or "—" between digits, normal or
 * non-breaking spaces, and tags / whitespace between two sentences.
 *
 * --apply: JSON backup first, then one transaction with guarded updates (the
 * old value is part of the WHERE, so a concurrent edit fails the whole run
 * instead of being overwritten) and, inside the same transaction, a new
 * published version of each builder page whose section texts changed
 * (the API's own buildPublishSnapshot + publishPageTx from dist/), then the
 * storefront cache is refreshed. Idempotent: a second --apply changes nothing.
 *
 * Rollback: restore the fields from the backup JSON (`rows[].old`, keyed by
 * table / id / field); restore the builder pages from the builder's
 * "Versions" list (the backup holds the previously published version ids).
 */
const fs = require('fs');
const path = require('path');
const { resolveBackupDir, checkBackupDir } = require('./backup-dir');
// Same draft-versus-published comparison as the template tidy script.
const { draftDiff, stableStringify } = require('./namez-product-template-tidy');

const STORE_SLUG = 'namez-se';
const LOCALE = 'sv';
const VERSION_LABEL = 'M177 delivery time 3–7';
const LEFTOVER_PRINT_LIMIT = 200;

// ── Targets ─────────────────────────────────────────────────────

/** `find` is a list of sentences; tags / whitespace may sit between them. */
const pair = (find, replace) => ({ find: Array.isArray(find) ? find : [find], replace });

const SV_ESTIMATE = 'Beräknad leveranstid: 3–7 arbetsdagar.';
const SV_LEVERANS = pair('Leverans inom 3–5 arbetsdagar i Sverige', 'Leverans inom 3–7 arbetsdagar i Sverige');
const SHIP_SV = pair('Standardfrakt (Skickas inom 2–4 arbetsdagar)', 'Standardfrakt (3–7 arbetsdagar)');
const SHIP_EN = pair('Standard shipping (ships in 2–4 business days)', 'Standard shipping (3–7 business days)');

const TARGETS = [
  {
    n: 1,
    table: 'ProductTranslation',
    // Product translation rows are deleted and re-created by a dashboard
    // save, so their ids are not stable: resolved by slug + locale.
    slug: 'personlig-3d-staende-namnskylt',
    fields: [
      {
        field: 'description',
        kind: 'text',
        pairs: [
          pair(
            ['Tillverkningen tar 2–3 dagar.', 'När beställningen har skickats tar leveransen ytterligare 3–4 arbetsdagar.'],
            SV_ESTIMATE,
          ),
        ],
      },
    ],
  },
  {
    n: 2,
    table: 'ProductFaqTranslation',
    id: 'cf544eb2-ca51-4695-af9c-437c7ab786fe',
    fields: [
      {
        field: 'answer',
        kind: 'text',
        pairs: [
          pair(
            ['Tillverkningen tar 2–3 dagar.', 'När skylten har skickats tar leveransen ytterligare 3–4 arbetsdagar.'],
            SV_ESTIMATE,
          ),
        ],
      },
    ],
  },
  {
    n: 3,
    table: 'ProductFaqTranslation',
    id: '147f9574-3cce-4fc5-96fe-e296593e2f88',
    fields: [{ field: 'answer', kind: 'text', pairs: [SV_LEVERANS] }],
  },
  {
    n: 4,
    table: 'PageSectionTranslation',
    id: '9130d644-c60b-4091-ad1e-04b78940ac07',
    expect: { pageType: 'HOME', sectionKey: 'faq-list' },
    fields: [
      {
        field: 'content',
        kind: 'json',
        pairs: [
          pair(
            'De flesta beställningar tillverkas för hand och skickas inom 3–5 arbetsdagar inom Sverige.',
            'Beräknad leveranstid inom Sverige: 3–7 arbetsdagar.',
          ),
        ],
      },
    ],
  },
  {
    n: 5,
    table: 'PageSectionTranslation',
    id: '3450d5ff-dc77-4a14-a518-f02b7c60cf57',
    expect: { pageType: 'HOME', sectionKey: 'steps' },
    fields: [
      {
        field: 'content',
        kind: 'json',
        pairs: [pair('Handgjord och levererad inom 3–5 dagar.', 'Handgjord och levererad inom 3–7 arbetsdagar.')],
      },
    ],
  },
  {
    n: 6,
    table: 'PageSectionTranslation',
    id: 'eee6452f-ee5d-40c7-a6b5-e868dc3cdaf2',
    expect: { pageType: 'HOME', sectionKey: 'feature-grid' },
    fields: [{ field: 'content', kind: 'json', pairs: [pair('Inom 3–5 arbetsdagar.', 'Inom 3–7 arbetsdagar.')] }],
  },
  {
    n: 7,
    table: 'PageSectionTranslation',
    id: 'c4865656-ccec-4a02-b76e-48e4fd4a63d3',
    expect: { pageType: 'FOOTER', sectionKey: 'trust-badges' },
    fields: [{ field: 'content', kind: 'json', pairs: [SV_LEVERANS] }],
  },
  {
    n: 8,
    table: 'StaticPageTranslation',
    id: 'e8d5b943-e8d7-4228-a0c8-3c577c775c72',
    // Round 3 also removes the next paragraph ("Handgjorda produkter: ... upp
    // till 14 dagar."); the dry run prints what follows for review.
    printTail: 300,
    fields: [
      {
        field: 'content',
        kind: 'text',
        pairs: [pair('Normal leveranstid är 3–5 arbetsdagar efter att produkten har färdigställts.', SV_ESTIMATE)],
      },
    ],
  },
  {
    n: 9,
    table: 'ShippingMethod',
    id: 'b7c57d27-feff-455f-8a8e-e188c58003df',
    fields: [
      { field: 'name', kind: 'text', pairs: [SHIP_SV, SHIP_EN] },
      // Only these two keys of `translations`; every other key is kept as is.
      { field: 'translations', kind: 'jsonKeys', keys: { sv: [SHIP_SV], en: [SHIP_EN] } },
    ],
  },
];

/**
 * Per table: Prisma delegate, the columns read, and how store ownership is
 * resolved through the relations (schema.prisma).
 */
const SV_HOME_BADGE = pair('Leverans inom 3–5 arbetsdagar i Sverige', 'Leverans inom 3–7 arbetsdagar i Sverige');

// Found by the leftover check of the first dry run (2026-12-05).
TARGETS.push(
  {
    n: 10,
    table: 'ProductTranslation',
    slug: 'personlig-3d-namnpresent',
    fields: [
      {
        field: 'description',
        kind: 'text',
        // Round 3: the owner wants 3–7 only, so the "(upp till 14 dagar för
        // specialbeställningar)" exception goes as well.
        pairs: [
          pair('Leverans: 2–3 dagar inom Sverige', 'Leverans: 3–7 arbetsdagar inom Sverige'),
          pair('3–7 arbetsdagar inom Sverige (upp till 14 dagar för specialbeställningar)', '3–7 arbetsdagar inom Sverige'),
        ],
      },
    ],
  },
  {
    n: 11,
    table: 'PageSectionTranslation',
    id: 'a7039a05-521e-44c2-8af1-bf37522d332b',
    expect: { pageType: 'HOME', sectionKey: 'sticky-cta-bar' },
    fields: [
      { field: 'content', kind: 'json', pairs: [pair('Levereras inom 3–5 dagar', 'Levereras inom 3–7 arbetsdagar')] },
    ],
  },
  {
    n: 12,
    table: 'PageSectionTranslation',
    id: '167d7fa8-8318-40a2-a4f8-ca04e48542a6',
    expect: { pageType: 'HOME', sectionKey: 'trust-badges' },
    fields: [{ field: 'content', kind: 'json', pairs: [SV_HOME_BADGE] }],
  },
  {
    n: 13,
    table: 'PageSectionTranslation',
    id: 'f0555ded-08bd-4034-ada6-f76d12102477',
    expect: { pageType: 'HOME', sectionKey: 'hero-slider' },
    fields: [
      { field: 'content', kind: 'json', pairs: [pair('levererade inom 3–5 dagar', 'levererade inom 3–7 arbetsdagar')] },
    ],
  },
);

const TABLES = {
  ProductTranslation: {
    delegate: 'productTranslation',
    select: { id: true, locale: true, description: true, product: { select: { creator_id: true } } },
    // Product.creator_id -> Creator <- Store.creator_id (1:1).
    owns: (row, store) => !!store.creator_id && row.product?.creator_id === store.creator_id,
    hasLocale: true,
  },
  ProductFaqTranslation: {
    delegate: 'productFaqTranslation',
    select: {
      id: true,
      locale: true,
      answer: true,
      faq: { select: { product: { select: { creator_id: true } } } },
    },
    owns: (row, store) => !!store.creator_id && row.faq?.product?.creator_id === store.creator_id,
    hasLocale: true,
  },
  PageSectionTranslation: {
    delegate: 'pageSectionTranslation',
    select: {
      id: true,
      locale: true,
      content: true,
      section: {
        select: { id: true, section_key: true, page_id: true, page: { select: { id: true, store_id: true, type: true } } },
      },
    },
    owns: (row, store) => row.section?.page?.store_id === store.id,
    hasLocale: true,
  },
  StaticPageTranslation: {
    delegate: 'staticPageTranslation',
    select: { id: true, locale: true, content: true, page: { select: { store_id: true, type: true } } },
    owns: (row, store) => row.page?.store_id === store.id,
    hasLocale: true,
  },
  PageTranslation: {
    delegate: 'pageTranslation',
    select: { id: true, locale: true, page_id: true, meta_description: true, page: { select: { store_id: true, type: true } } },
    owns: (row, store) => row.page?.store_id === store.id,
    hasLocale: true,
  },
  Store: {
    delegate: 'store',
    select: { id: true, theme_config: true, description: true },
    owns: (row, store) => row.id === store.id,
    hasLocale: false,
  },
  ShippingMethod: {
    delegate: 'shippingMethod',
    select: {
      id: true,
      name: true,
      translations: true,
      zone: { select: { profile: { select: { creator_id: true } } } },
    },
    // ShippingMethod -> ShippingZone -> ShippingProfile.creator_id.
    owns: (row, store) => !!store.creator_id && row.zone?.profile?.creator_id === store.creator_id,
    hasLocale: false,
  },
};

// ── Arguments ───────────────────────────────────────────────────

function parseArgs(argv, env = process.env) {
  return {
    apply: argv.includes('--apply'),
    publishDraftChanges: argv.includes('--publish-draft-changes'),
    backupDir: resolveBackupDir({ argv, env }),
  };
}

// ── API modules from dist/ ──────────────────────────────────────

/** buildPublishSnapshot / publishPageTx / SECTION_READ_ORDER from the build. */
function loadApiModules(apiDir = process.cwd()) {
  for (const base of ['dist/src/modules/pages-v2', 'dist/modules/pages-v2']) {
    const dir = path.resolve(apiDir, base);
    if (!fs.existsSync(path.join(dir, 'pages-v2.service.js'))) continue;
    const service = require(path.join(dir, 'pages-v2.service.js'));
    const snapshot = require(path.join(dir, 'page-snapshot.js'));
    const mods = {
      buildPublishSnapshot: service.buildPublishSnapshot,
      publishPageTx: service.publishPageTx,
      SECTION_READ_ORDER: snapshot.SECTION_READ_ORDER,
    };
    const missing = Object.entries(mods)
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (missing.length) throw new Error(`dist/ is missing ${missing.join(', ')}: rebuild the API.`);
    return mods;
  }
  throw new Error('API build (dist/) not found: run from the API directory after a build.');
}

// ── Text helpers (pure; no database) ────────────────────────────

const SPACE = '(?:\\s|&nbsp;|&#160;)'; // \s includes U+00A0
const DASH = '(?:[-\\u2010-\\u2015\\u2212]|&ndash;|&mdash;|&#8211;|&#8212;)';
const GAP = `((?:${SPACE}|<[^>]+>)*)`; // between two sentences: whitespace and tags
const DASH_CHARS = /[-‐-―−]/;

/** Regex source of one sentence: any dash form, any space form. */
function sentenceSource(sentence) {
  let out = '';
  for (let i = 0; i < sentence.length; i++) {
    const ch = sentence[i];
    if (/\s/.test(ch)) {
      while (i + 1 < sentence.length && /\s/.test(sentence[i + 1])) i++;
      out += `${SPACE}+`;
    } else if (DASH_CHARS.test(ch)) {
      out += `${SPACE}*${DASH}${SPACE}*`;
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    }
  }
  return out;
}

/** Global regex of the sentences in order, with one captured gap between each two. */
function tolerantRegex(sentences) {
  return new RegExp(sentences.map(sentenceSource).join(GAP), 'g');
}

/**
 * Pair for a sentence whose exact ending is not known: `first` is matched
 * tolerantly, then a gap (tags / whitespace), then `nextStart` and the rest
 * of THAT sentence up to its full stop (no tag inside). One captured gap.
 */
function sentencePlusNext(first, nextStart, replace) {
  return {
    re: `${sentenceSource(first)}${GAP}${sentenceSource(nextStart)}[^.<]*\\.`,
    gaps: 1,
    find: [first, nextStart],
    replace,
  };
}

// Round 2 (2026-12-05): the Swedish store text in theme_config and the other
// locales. German keeps its own figures ("3–7 Werktage", "bis zu 14 Tage");
// only the production sentence goes.
const NAMEPLATE_PRODUCT = 'e91490fe-eda5-45db-874c-f29b4b84a080';
const EN_ESTIMATE = 'Estimated delivery time: 3–7 business days.';
const AR_ESTIMATE = 'مدة التوصيل المتوقعة: 3–7 أيام عمل.';
const FR_ESTIMATE = 'Délai de livraison estimé : 3 à 7 jours ouvrés.';
const DE_DELIVERY = 'Die Lieferzeit nach Deutschland beträgt in der Regel 3–7 Werktage.';
const text = (field, pairs) => [{ field, kind: 'text', pairs }];
const json = (pairs) => [{ field: 'content', kind: 'json', pairs }];

TARGETS.push(
  {
    n: 14,
    table: 'Store',
    storeRow: true,
    fields: [
      {
        field: 'theme_config',
        kind: 'json',
        pairs: [
          pair('levereras inom 3–5 arbetsdagar i Sverige', 'levereras inom 3–7 arbetsdagar i Sverige'),
          // translations.sv.metaDescription
          SV_LEVERANS,
        ],
      },
    ],
  },
  // Product description of the standing nameplate, other locales.
  {
    n: 15, table: 'ProductTranslation', productId: NAMEPLATE_PRODUCT, locale: 'en',
    fields: text('description', [sentencePlusNext('Production takes 2–3 days.', 'Once your order has been shipped', EN_ESTIMATE)]),
  },
  {
    n: 16, table: 'ProductTranslation', productId: NAMEPLATE_PRODUCT, locale: 'ar',
    fields: text('description', [
      { re: `${sentenceSource('يستغرق التصنيع 2–3 أيام')}[،,]?${SPACE}*${sentenceSource('وبعد شحن الطلب')}[^.<]*\\.`, gaps: 0, find: ['يستغرق التصنيع'], replace: AR_ESTIMATE },
    ]),
  },
  {
    n: 17, table: 'ProductTranslation', productId: NAMEPLATE_PRODUCT, locale: 'fr',
    fields: text('description', [sentencePlusNext('La fabrication prend 2 à 3 jours.', 'Une fois', FR_ESTIMATE)]),
  },
  {
    n: 18, table: 'ProductTranslation', productId: NAMEPLATE_PRODUCT, locale: 'de',
    fields: text('description', [sentencePlusNext('Die Herstellung dauert 2 Werktage.', 'Anschließend', DE_DELIVERY)]),
  },
  // Its delivery FAQ, other locales.
  {
    n: 19, table: 'ProductFaqTranslation', id: '1eee5bbe-4e9f-45b1-a4c4-a20c275f3835', locale: 'en',
    fields: text('answer', [sentencePlusNext('Production takes 2–3 days.', 'Once the sign has been shipped', EN_ESTIMATE)]),
  },
  {
    n: 20, table: 'ProductFaqTranslation', id: '3696a79f-e462-4c82-aa90-494a2ff9885e', locale: 'ar',
    fields: text('answer', [sentencePlusNext('يستغرق التصنيع 2–3 أيام.', 'وبعد شحن اللوحة', AR_ESTIMATE)]),
  },
  {
    n: 21, table: 'ProductFaqTranslation', id: '8e46f37a-8062-4e1f-9d74-5e487a504a28', locale: 'fr',
    fields: text('answer', [sentencePlusNext('La fabrication prend 2 à 3 jours.', 'Une fois', FR_ESTIMATE)]),
  },
  {
    n: 22, table: 'ProductFaqTranslation', id: '3ff30965-42c2-4320-89ed-06e7c7bd2a0b', locale: 'de',
    fields: text('answer', [sentencePlusNext('Die Herstellung dauert 2 Werktage.', 'Nach dem Versand aus Schweden', DE_DELIVERY)]),
  },
  // Home page sections, en / ar.
  {
    n: 23, table: 'PageSectionTranslation', id: 'aa3aa5b8-a1a8-49d7-9f14-1a6089ba34f8', locale: 'en',
    expect: { pageType: 'HOME', sectionKey: 'faq-list' },
    fields: json([pair('Most orders are handmade and shipped within 3–5 business days inside Sweden.', 'Estimated delivery time within Sweden: 3–7 business days.')]),
  },
  {
    n: 24, table: 'PageSectionTranslation', id: '58e0e3bf-146f-4f16-9228-f54548d2826c', locale: 'ar',
    expect: { pageType: 'HOME', sectionKey: 'faq-list' },
    fields: json([pair('تُصنَع معظم الطلبات يدوياً وتُشحَن خلال 3–5 أيام عمل.', AR_ESTIMATE)]),
  },
  {
    n: 25, table: 'PageSectionTranslation', id: 'bd107897-318a-4874-8d2d-76e5b29e8b6b', locale: 'en',
    expect: { pageType: 'HOME', sectionKey: 'feature-grid' },
    fields: json([pair('Within 3–5 business days.', 'Within 3–7 business days.')]),
  },
  {
    n: 26, table: 'PageSectionTranslation', id: 'b28c4f3c-b335-4c09-a12a-29bdcfb82924', locale: 'ar',
    expect: { pageType: 'HOME', sectionKey: 'feature-grid' },
    fields: json([pair('خلال 3–5 أيام عمل.', 'خلال 3–7 أيام عمل.')]),
  },
  // Home page meta description (en).
  {
    n: 27, table: 'PageTranslation', id: 'c3a2c3c5-8e32-4143-80a5-b185cadfd249', locale: 'en',
    fields: text('meta_description', [pair('delivered in 3–5 days', 'delivered in 3–7 business days')]),
  },
  // Found by the all-locale leftover check of the round 2 dry run.
  {
    n: 28, table: 'PageSectionTranslation', id: '2c5d84b1-21a5-43b1-85d0-16f7fb48ac70', locale: 'en',
    expect: { pageType: 'HOME', sectionKey: 'steps' },
    fields: json([pair('Handmade and delivered in 3–5 days.', 'Handmade and delivered in 3–7 business days.')]),
  },
  {
    n: 29, table: 'PageSectionTranslation', id: 'd1023e8b-4b56-4c36-af68-dfb6c19d3294', locale: 'ar',
    expect: { pageType: 'HOME', sectionKey: 'steps' },
    fields: json([pair('صناعة يدوية وتوصيل خلال 3–5 أيام.', 'صناعة يدوية وتوصيل خلال 3–7 أيام عمل.')]),
  },
  {
    n: 30, table: 'PageSectionTranslation', id: '58531402-a9ab-464c-bc82-ed08c5808fa3', locale: 'ar',
    expect: { pageType: 'HOME', sectionKey: 'trust-badges' },
    fields: json([pair('3–5 أيام عمل', '3–7 أيام عمل')]),
  },
  {
    n: 31, table: 'PageSectionTranslation', id: '5706d09d-47c6-4014-86d4-e6322b19faa3', locale: 'en',
    expect: { pageType: 'HOME', sectionKey: 'trust-badges' },
    fields: json([pair('Delivery within 3–5 working days in Sweden', 'Delivery within 3–7 business days in Sweden')]),
  },
  {
    n: 32, table: 'PageSectionTranslation', id: '9ab8dbb9-c4e2-42a1-952b-b9464acd6adf', locale: 'en',
    expect: { pageType: 'HOME', sectionKey: 'sticky-cta-bar' },
    fields: json([pair('Delivered in 3–5 days', 'Delivered in 3–7 business days')]),
  },
  {
    n: 33, table: 'PageSectionTranslation', id: 'eca0c545-3438-433d-b297-4352396f6873', locale: 'ar',
    expect: { pageType: 'HOME', sectionKey: 'sticky-cta-bar' },
    fields: json([pair('توصيل خلال 3–5 أيام', 'توصيل خلال 3–7 أيام عمل')]),
  },
  {
    n: 34,
    table: 'Store',
    storeRow: true,
    fields: text('description', [pair('within 3 to 5 business days', 'within 3 to 7 business days')]),
  },
  // Round 3 (owner, 2026-12-05): 3–7 only, no "up to 14 days" exception in
  // any locale. Product rows are resolved by slug + locale.
  {
    n: 35, table: 'ProductTranslation', slug: 'personalisiertes-3d-namensschild-zwei-namen', locale: 'de',
    fields: text('description', [pair('in der Regel 3–7 Werktage (bis zu 14 Tage bei Sonderanfertigungen)', 'in der Regel 3–7 Werktage')]),
  },
  {
    n: 36, table: 'ProductTranslation', slug: 'personalized-3d-naming-gift', locale: 'ar',
    fields: text('description', [pair('خلال 3–7 أيام عمل (حتى 14 يومًا للطلبات الخاصة)', 'خلال 3–7 أيام عمل')]),
  },
  {
    n: 37, table: 'ProductTranslation', slug: 'personalized-3d-naming-gift', locale: 'en',
    fields: text('description', [pair('within 3–7 business days (up to 14 days for custom orders)', 'within 3–7 business days')]),
  },
  {
    n: 38, table: 'ProductTranslation', slug: 'plaque-prenom-3d-personnalisee-deux-prenoms', locale: 'fr',
    fields: text('description', [pair('3 à 7 jours ouvrés (jusqu’à 14 jours pour les commandes spéciales)', '3 à 7 jours ouvrés')]),
  },
);

// Swedish shipping policy (target 8): the whole "Handgjorda produkter"
// paragraph goes. Done when no "14 dagar" is left in the field.
TARGETS.find((t) => t.n === 8).fields[0].pairs.push({
  re: `<p>${SPACE}*<strong>${SPACE}*Handgjorda produkter:${SPACE}*</strong>[^<]*14${SPACE}*dagar\.${SPACE}*</p>`,
  gaps: 0,
  find: ['Handgjorda produkter'],
  replace: '',
  doneWhenAbsent: /14(?:\s|&nbsp;)*dagar/i,
});


/**
 * What to keep of the tags that sat BETWEEN two matched sentences. A gap
 * that only closes and re-opens the same elements (`</p><p>`,
 * `</span></p><p><span>`) or holds line breaks is dropped: both sentences
 * become one. Anything else (e.g. a lone `</strong>`) is kept after the new
 * sentence, so the markup around the match stays balanced.
 */
function gapKeep(gaps) {
  const tags = gaps.join('').match(/<[^>]+>/g) || [];
  const closers = [];
  const openers = [];
  let mirrored = true;
  const kept = [];
  for (const tag of tags) {
    const m = /^<\s*(\/?)\s*([a-zA-Z0-9]+)/.exec(tag);
    if (!m) {
      mirrored = false;
      kept.push(tag);
      continue;
    }
    const name = m[2].toLowerCase();
    if (!m[1] && (name === 'br' || /\/\s*>$/.test(tag))) continue; // void: dropped either way
    kept.push(tag);
    if (m[1]) {
      if (openers.length) mirrored = false; // a closer after an opener
      closers.push(name);
    } else {
      openers.push(name);
    }
  }
  if (mirrored && stableStringify(openers) === stableStringify(closers.slice().reverse())) return '';
  return kept.join('');
}

/** Display form of an HTML fragment: tags removed, entities of spaces / dashes decoded. */
function stripTags(html) {
  return String(html)
    .replace(/^[^<>]*>/, '') // tail of a tag cut by slicing
    .replace(/<[^>]*$/, '') // head of a tag cut by slicing
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&ndash;|&#8211;/g, '–')
    .replace(/&mdash;|&#8212;/g, '—')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Applies the pairs to one string.
 * @returns {{ out: string, hits: Array, already: boolean }} `already`: a
 *   replacement text is present where its find is not.
 */
function evalString(str, pairs) {
  let out = str;
  const hits = [];
  let already = false;
  let alreadyTail = null;
  for (const p of pairs) {
    const gaps = p.re ? p.gaps : p.find.length - 1;
    let found = false;
    out = out.replace(p.re ? new RegExp(p.re, 'g') : tolerantRegex(p.find), (match, ...rest) => {
      const offset = rest[gaps];
      const whole = rest[gaps + 1];
      const end = offset + match.length;
      const replacement = p.replace + gapKeep(rest.slice(0, gaps));
      found = true;
      hits.push({
        left: stripTags(whole.slice(Math.max(0, offset - 600), offset)).slice(-80),
        match: stripTags(match),
        replacement: stripTags(replacement),
        right: stripTags(whole.slice(end, end + 800)).slice(0, 80),
        tail: whole.slice(end, end + 8000),
      });
      return replacement;
    });
    if (!found && p.replace === '') {
      // A removal: done when the removed text is no longer there.
      if (p.doneWhenAbsent && !p.doneWhenAbsent.test(out)) already = true;
    } else if (!found) {
      const done = tolerantRegex([p.replace]).exec(out);
      if (done) {
        already = true;
        alreadyTail = out.slice(done.index + done[0].length, done.index + done[0].length + 8000);
      }
    }
  }
  return { out, hits, already, alreadyTail };
}

/**
 * Applies the pairs to every string value of a JSON value. Key order and all
 * other values are kept; an unchanged subtree is returned as the same object.
 */
function evalJson(value, pairs, pathLabel = '') {
  if (typeof value === 'string') {
    const r = evalString(value, pairs);
    return {
      out: r.out,
      hits: r.hits.map((h) => ({ ...h, path: pathLabel })),
      already: r.already,
    };
  }
  if (Array.isArray(value)) {
    const parts = value.map((v, i) => evalJson(v, pairs, `${pathLabel}[${i}]`));
    const hits = parts.flatMap((p) => p.hits);
    return { out: hits.length ? parts.map((p) => p.out) : value, hits, already: parts.some((p) => p.already) };
  }
  if (value && typeof value === 'object') {
    const out = {};
    const hits = [];
    let already = false;
    for (const key of Object.keys(value)) {
      const r = evalJson(value[key], pairs, pathLabel ? `${pathLabel}.${key}` : key);
      out[key] = r.out;
      hits.push(...r.hits);
      already = already || r.already;
    }
    return { out: hits.length ? out : value, hits, already };
  }
  return { out: value, hits: [], already: false };
}

/** Result of one field definition on the stored value. */
function evalField(def, value) {
  if (def.kind === 'text') {
    if (typeof value !== 'string') return { changed: false, hits: [], already: false, out: value };
    const r = evalString(value, def.pairs);
    return { ...r, changed: r.out !== value };
  }
  if (def.kind === 'json') {
    const r = evalJson(value, def.pairs);
    return { ...r, changed: r.hits.length > 0 };
  }
  // jsonKeys: named top-level keys of a JSON object, each with its own pairs.
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { changed: false, hits: [], already: false, out: value };
  }
  const out = {};
  const hits = [];
  let already = false;
  for (const key of Object.keys(value)) {
    const pairs = def.keys[key];
    if (!pairs || typeof value[key] !== 'string') {
      out[key] = value[key];
      continue;
    }
    const r = evalString(value[key], pairs);
    out[key] = r.out;
    hits.push(...r.hits.map((h) => ({ ...h, path: key })));
    already = already || r.already;
  }
  return { out: hits.length ? out : value, hits, already, changed: hits.length > 0 };
}

// ── Leftover check (pure part) ──────────────────────────────────

const PRODUCTION_WORDS =
  /tillverkning(?:en)?\s+tar|produktionstid|tillverkningstid|production takes|production time|herstellung dauert|fabrication prend|يستغرق التصنيع|مدة التصنيع|(?:upp till|bis zu|up to|jusqu.à|حتى)\s*14\s/gi;
// A day RANGE ("2–4 dagar"); a single number ("30 dagars öppet köp") never matches.
const DAY_RANGE =
  /(?<!\d)(\d{1,3})\s*(?:[-‐-―−]|till|to|bis|à|إلى)\s*(\d{1,3})\s*(arbetsdagar|vardagar|dagar|business days|working days|days|werktage|arbeitstage|tage|jours|أيام|ايام)/gi;

/** 160-character snippets of what still mentions production time or another day range. */
function leftoverSnippets(text) {
  const plain = stripTags(text);
  const spots = [];
  for (const m of plain.matchAll(PRODUCTION_WORDS)) spots.push({ index: m.index, length: m[0].length });
  for (const m of plain.matchAll(DAY_RANGE)) {
    if (m[1] === '3' && m[2] === '7') continue;
    spots.push({ index: m.index, length: m[0].length });
  }
  spots.sort((a, b) => a.index - b.index);
  const out = [];
  let coveredTo = -1;
  for (const s of spots) {
    if (s.index + s.length <= coveredTo) continue; // already inside the previous snippet
    const start = Math.max(0, s.index - Math.max(0, Math.floor((160 - s.length) / 2)));
    out.push(plain.slice(start, start + 160));
    coveredTo = start + 160;
  }
  return out;
}

/** Every string value of a JSON value, with its path. */
function jsonStrings(value, pathLabel = '', out = []) {
  if (typeof value === 'string') out.push({ path: pathLabel, text: value });
  else if (Array.isArray(value)) value.forEach((v, i) => jsonStrings(v, `${pathLabel}[${i}]`, out));
  else if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) jsonStrings(value[k], pathLabel ? `${pathLabel}.${k}` : k, out);
  }
  return out;
}

// ── Database ────────────────────────────────────────────────────

function pageInclude(SECTION_READ_ORDER) {
  return {
    translations: true,
    sections: { include: { translations: true }, orderBy: SECTION_READ_ORDER },
    published_version: { select: { id: true, label: true, snapshot: true } },
  };
}

async function revalidate(slug, env) {
  const base = env.STOREFRONT_URL;
  const secret = env.REVALIDATE_SECRET;
  if (!base || !secret) {
    console.log('Revalidation skipped (STOREFRONT_URL / REVALIDATE_SECRET not set).');
    return;
  }
  try {
    const res = await fetch(`${base}/api/revalidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-revalidate-secret': secret },
      body: JSON.stringify({ slug }),
    });
    console.log(`Revalidation: HTTP ${res.status}`);
  } catch (err) {
    console.log(`Revalidation failed: ${err.message}`);
  }
}

/** Reads one target row, checks ownership / locale and computes its changes. */
async function evaluateTarget(prisma, store, target) {
  const table = TABLES[target.table];
  let row;
  const locale = target.locale || LOCALE;
  if (target.storeRow) {
    target.id = store.id;
    row = await prisma[table.delegate].findUnique({ where: { id: store.id }, select: table.select });
  } else if (target.slug || target.productId) {
    // Scoped to the store's own products and the locale; the row id is
    // filled in so the printout, the backup and the guarded update use it.
    const found = await prisma[table.delegate].findMany({
      where: {
        ...(target.productId ? { product_id: target.productId } : { slug: target.slug }),
        locale,
        product: { creator_id: store.creator_id },
      },
      select: table.select,
      take: 2,
    });
    if (found.length > 1) {
      return { target, state: 'ROW MISSING', reason: `several ${locale} rows for ${target.slug || target.productId}; not touched` };
    }
    row = found[0];
    if (row) target.id = row.id;
    else target.id = `${target.slug ? 'slug' : 'product'} ${target.slug || target.productId} (${locale})`;
  } else {
    row = await prisma[table.delegate].findUnique({ where: { id: target.id }, select: table.select });
  }
  if (!row) return { target, state: 'ROW MISSING', reason: 'no row with this id / slug' };
  if (!table.owns(row, store)) {
    return { target, state: 'WRONG STORE', reason: `the row does not belong to store ${store.slug}; not touched` };
  }
  if (table.hasLocale && row.locale !== locale) {
    return { target, state: 'WRONG LOCALE', reason: `the row is locale "${row.locale}", expected "${locale}"; not touched` };
  }
  const warnings = [];
  if (target.expect) {
    const pageType = row.section?.page?.type;
    const sectionKey = row.section?.section_key;
    if (pageType !== target.expect.pageType || sectionKey !== target.expect.sectionKey) {
      warnings.push(
        `expected ${target.expect.pageType} / ${target.expect.sectionKey}, the row is on ${pageType} / ${sectionKey}`,
      );
    }
  }
  const fields = target.fields.map((def) => ({ def, old: row[def.field], ...evalField(def, row[def.field]) }));
  let state = 'NOT FOUND';
  if (fields.some((f) => f.changed)) state = 'WILL CHANGE';
  else if (fields.some((f) => f.already)) state = 'ALREADY DONE';
  const pageId = row.section?.page_id || (target.table === 'PageTranslation' ? row.page_id : null) || null;
  return { target, row, fields, state, warnings, pageId };
}

function printTarget(result) {
  const { target, state } = result;
  const fieldNames = target.fields.map((f) => f.field).join(', ');
  console.log(`\n[${target.n}] ${target.table} ${target.id} [${target.locale || (target.storeRow ? 'store' : LOCALE)}] (${fieldNames}): ${state}`);
  if (result.reason) {
    console.log(`    ${result.reason}`);
    return;
  }
  for (const w of result.warnings) console.log(`    WARNING: ${w}`);
  for (const f of result.fields) {
    for (const h of f.hits) {
      const where = h.path ? `${f.def.field} ${h.path}` : f.def.field;
      console.log(`    ${where}`);
      console.log(`      BEFORE: ...${h.left} [${h.match}] ${h.right}...`);
      console.log(`      AFTER:  ...${h.left} [${h.replacement}] ${h.right}...`);
      if (target.printTail) {
        console.log(`      NEXT ${target.printTail} CHARACTERS (not changed, for review):`);
        console.log(`        ${stripTags(h.tail).slice(0, target.printTail)}`);
      }
    }
    if (!f.hits.length && f.already && target.printTail && f.alreadyTail) {
      console.log(`    ${f.def.field}: NEXT ${target.printTail} CHARACTERS after the new sentence (for review):`);
      console.log(`        ${stripTags(f.alreadyTail).slice(0, target.printTail)}`);
    }
  }
  if (state === 'NOT FOUND') {
    for (const f of result.fields) {
      const text = typeof f.old === 'string' ? f.old : JSON.stringify(f.old ?? null);
      console.log(`    ${f.def.field} starts with: ${stripTags(text).slice(0, 300)}`);
    }
  }
}

/**
 * Information only: what in the store's Swedish content still mentions
 * production time or a day range other than 3–7, AFTER the planned changes.
 */
async function leftoverCheck(prisma, store, results) {
  // Planned new values, so the targets themselves are not listed.
  const planned = new Map();
  for (const r of results) {
    if (r.state !== 'WILL CHANGE') continue;
    for (const f of r.fields) if (f.changed) planned.set(`${r.target.table}:${r.target.id}:${f.def.field}`, f.out);
  }
  const value = (table, id, field, stored) => {
    const key = `${table}:${id}:${field}`;
    return planned.has(key) ? planned.get(key) : stored;
  };
  const found = [];
  const scan = (table, id, field, text) => {
    if (typeof text !== 'string' || !text) return;
    for (const snippet of leftoverSnippets(text)) found.push({ table, id, field, snippet });
  };

  const byCreator = store.creator_id ? { creator_id: store.creator_id } : null;
  if (byCreator) {
    const products = await prisma.productTranslation.findMany({
      where: { product: byCreator },
      select: { id: true, locale: true, description: true, short_description: true },
    });
    for (const t of products) {
      scan(`ProductTranslation [${t.locale}]`, t.id, 'description', value('ProductTranslation', t.id, 'description', t.description));
      scan(`ProductTranslation [${t.locale}]`, t.id, 'short_description', t.short_description);
    }
    const faqs = await prisma.productFaqTranslation.findMany({
      where: { faq: { product: byCreator } },
      select: { id: true, locale: true, answer: true },
    });
    for (const t of faqs) scan(`ProductFaqTranslation [${t.locale}]`, t.id, 'answer', value('ProductFaqTranslation', t.id, 'answer', t.answer));
    const methods = await prisma.shippingMethod.findMany({
      where: { zone: { profile: byCreator } },
      select: { id: true, name: true, translations: true },
    });
    for (const m of methods) {
      scan('ShippingMethod', m.id, 'name', value('ShippingMethod', m.id, 'name', m.name));
      const tr = value('ShippingMethod', m.id, 'translations', m.translations);
      if (tr && typeof tr === 'object') for (const k of Object.keys(tr)) scan('ShippingMethod', m.id, `translations.${k}`, tr[k]);
    }
  }
  const sections = await prisma.pageSectionTranslation.findMany({
    where: { section: { page: { store_id: store.id } } },
    select: { id: true, locale: true, content: true, section: { select: { section_key: true, page: { select: { type: true } } } } },
  });
  for (const t of sections) {
    const content = value('PageSectionTranslation', t.id, 'content', t.content);
    const place = `${t.section?.page?.type || '?'} / ${t.section?.section_key || '?'} [${t.locale}]`;
    for (const s of jsonStrings(content)) scan(`PageSectionTranslation (${place})`, t.id, `content ${s.path}`, s.text);
  }
  const statics = await prisma.staticPageTranslation.findMany({
    where: { page: { store_id: store.id } },
    select: { id: true, locale: true, content: true },
  });
  for (const t of statics) {
    scan(`StaticPageTranslation [${t.locale}]`, t.id, 'content', value('StaticPageTranslation', t.id, 'content', t.content));
  }

  const metas = await prisma.pageTranslation.findMany({
    where: { page: { store_id: store.id } },
    select: { id: true, locale: true, meta_description: true },
  });
  for (const t of metas) {
    scan(`PageTranslation [${t.locale}]`, t.id, 'meta_description', value('PageTranslation', t.id, 'meta_description', t.meta_description));
  }
  const storeRow = await prisma.store.findUnique({ where: { id: store.id }, select: { theme_config: true, description: true } });
  for (const st of jsonStrings(value('Store', store.id, 'theme_config', storeRow?.theme_config))) {
    scan('Store', store.id, `theme_config ${st.path}`, st.text);
  }
  scan('Store', store.id, 'description', value('Store', store.id, 'description', storeRow?.description));

  console.log(`\nLEFTOVER CHECK (all locales, after the planned changes; information only): ${found.length} match(es)`);
  for (const f of found.slice(0, LEFTOVER_PRINT_LIMIT)) {
    console.log(`  ${f.table} ${f.id} ${f.field}`);
    console.log(`    ...${f.snippet}...`);
  }
  if (found.length > LEFTOVER_PRINT_LIMIT) console.log(`  ... and ${found.length - LEFTOVER_PRINT_LIMIT} more`);
}

/** WHERE of a guarded update: the row id plus the old value of every changed field. */
function guardedWhere(result) {
  const where = { id: result.target.id };
  for (const f of result.fields) {
    if (!f.changed) continue;
    where[f.def.field] = f.def.kind === 'text' ? f.old : { equals: f.old };
  }
  return where;
}

/**
 * Whole run. `prisma` and `mods` are injected so the sequence can be
 * exercised against a mock without a database. Returns an exit code.
 */
async function run({ prisma, mods, argv = process.argv, env = process.env }) {
  const opts = parseArgs(argv, env);
  // Dry run included: a backup that cannot be written stops the run here.
  const backupCheck = checkBackupDir(opts.backupDir);
  if (!backupCheck.ok) {
    console.error(`ERROR: ${backupCheck.error}`);
    return 1;
  }
  if (backupCheck.warning) console.warn(`WARNING: ${backupCheck.warning}`);
  console.log(`Backup dir: ${opts.backupDir} (writable)`);
  const { buildPublishSnapshot, publishPageTx, SECTION_READ_ORDER } = mods;
  const include = pageInclude(SECTION_READ_ORDER);

  const store = await prisma.store.findUnique({
    where: { slug: STORE_SLUG },
    select: { id: true, slug: true, creator_id: true },
  });
  if (!store) throw new Error(`Store ${STORE_SLUG} not found`);
  console.log(`${opts.apply ? 'APPLY' : 'DRY RUN'}: store ${store.slug} (${store.id}), locale ${LOCALE}`);

  // 1. Targets.
  const results = [];
  for (const target of TARGETS) {
    const result = await evaluateTarget(prisma, store, target);
    results.push(result);
    printTarget(result);
  }
  const willChange = results.filter((r) => r.state === 'WILL CHANGE');
  const counts = {
    changed: willChange.length,
    already: results.filter((r) => r.state === 'ALREADY DONE').length,
    notFound: results.filter((r) => r.state === 'NOT FOUND').length,
    refused: results.filter((r) => r.reason).length,
  };

  // 2. Builder pages of the section targets: published version + draft guard.
  const pageIds = [...new Set(results.filter((r) => r.pageId).map((r) => r.pageId))];
  const publishIds = new Set(willChange.filter((r) => r.pageId).map((r) => r.pageId));
  const pages = [];
  let blocked = false;
  console.log('\nBuilder pages:');
  for (const pageId of pageIds) {
    const page = await prisma.page.findUniqueOrThrow({ where: { id: pageId }, include });
    const diff = draftDiff(page, buildPublishSnapshot);
    const willPublish = publishIds.has(pageId);
    pages.push({ id: page.id, type: page.type, publishedVersionId: page.published_version?.id || null, diff, willPublish });
    console.log(
      `  ${page.type} page ${page.id}: published version ${page.published_version?.id || 'none'}; ` +
        (willPublish ? `will publish "${VERSION_LABEL}"` : 'no section text to change, not published by this run'),
    );
    if (!diff.length) {
      console.log('    Draft matches the published version.');
      continue;
    }
    console.log(`    WARNING: unpublished builder edits${willPublish ? ' (they would be published too)' : ''}:`);
    for (const d of diff) console.log(`      - ${d}`);
    if (willPublish && !opts.publishDraftChanges) blocked = true;
  }
  if (!pageIds.length) console.log('  none');

  // 3. Leftovers (dry run only).
  if (!opts.apply) await leftoverCheck(prisma, store, results);

  const summary = (extra, written = false) => {
    console.log('\nSUMMARY');
    console.log(
      `  ${written ? 'Changed' : 'To change'}: ${counts.changed}; already done: ${counts.already}; ` +
        `not found: ${counts.notFound}; refused (wrong store / locale / missing row): ${counts.refused}`,
    );
    for (const line of extra) console.log(`  ${line}`);
  };

  if (blocked) {
    console.log(
      '\nSTOP: a page to publish has unpublished builder edits (see WARNING above). Publish or discard them in ' +
        'the builder first, or re-run with --publish-draft-changes to publish them together.',
    );
  } else if (publishIds.size && pages.some((p) => p.willPublish && p.diff.length)) {
    console.log('\n--publish-draft-changes: the unpublished edits above will be published together with this change.');
  }

  if (!willChange.length) {
    summary(['Nothing to write.']);
    return 0;
  }
  if (!opts.apply) {
    summary([`Dry run: nothing written. Re-run with --apply to write and publish "${VERSION_LABEL}".`]);
    return 0;
  }
  if (blocked) {
    summary(['Nothing written.']);
    return 1;
  }

  // 4. Backup BEFORE any write: old value of every field to change, plus the
  //    currently published version of the builder pages.
  const stamp = new Date().toISOString().replace(/[:.]/g, '');
  const backupFile = path.join(opts.backupDir, `m177-namez-delivery-time-${stamp}.json`);
  const backup = {
    label: VERSION_LABEL,
    created_at: new Date().toISOString(),
    store: { id: store.id, slug: store.slug },
    published_versions: pages.map((p) => ({ page_id: p.id, type: p.type, published_version_id: p.publishedVersionId })),
    rows: willChange.flatMap((r) =>
      r.fields.filter((f) => f.changed).map((f) => ({ table: r.target.table, id: r.target.id, field: f.def.field, old: f.old, new: f.out })),
    ),
  };
  fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2), { mode: 0o600 });
  console.log(`\nBackup written: ${backupFile}`);

  // 5. One transaction: guarded row updates, then the page publishes.
  const toPublish = pages.filter((p) => p.willPublish);
  const published = await prisma.$transaction(
    async (tx) => {
      // The pages must be as they were read: same published version, same draft state.
      for (const p of toPublish) {
        const current = await tx.page.findUniqueOrThrow({ where: { id: p.id }, include });
        if ((current.published_version?.id || null) !== p.publishedVersionId) {
          throw new Error(`${p.type} page was published meanwhile; nothing written. Run the dry run again.`);
        }
        if (stableStringify(draftDiff(current, buildPublishSnapshot)) !== stableStringify(p.diff)) {
          throw new Error(`${p.type} page draft changed while the script ran; nothing written. Run the dry run again.`);
        }
      }
      for (const r of willChange) {
        const data = {};
        for (const f of r.fields) if (f.changed) data[f.def.field] = f.out;
        const res = await tx[TABLES[r.target.table].delegate].updateMany({ where: guardedWhere(r), data });
        if (res.count !== 1) {
          throw new Error(
            `[${r.target.n}] ${r.target.table} ${r.target.id} changed while the script ran; nothing written. ` +
              'Run the dry run again.',
          );
        }
        console.log(`  Updated [${r.target.n}] ${r.target.table} ${r.target.id}`);
      }
      const versions = [];
      for (const p of toPublish) {
        const fresh = await tx.page.findUniqueOrThrow({
          where: { id: p.id },
          include: { translations: true, sections: { include: { translations: true }, orderBy: SECTION_READ_ORDER } },
        });
        const version = await publishPageTx(tx, p.id, buildPublishSnapshot(fresh), VERSION_LABEL);
        versions.push({ type: p.type, pageId: p.id, versionId: version.id, previous: p.publishedVersionId });
      }
      return versions;
    },
    { timeout: 30000 },
  );
  for (const v of published) {
    console.log(`Published ${v.type} page ${v.pageId}: version ${v.versionId} "${VERSION_LABEL}" (was ${v.previous || 'none'})`);
  }

  await revalidate(store.slug, env);
  summary(
    [
      `Backup file: ${backupFile}`,
      published.length
        ? `Published versions: ${published.map((v) => `${v.type} ${v.versionId}`).join(', ')}`
        : 'Published versions: none (no builder page text changed)',
      'Check the home page, a product page, the shipping policy and the checkout on https://namez.se',
    ],
    true,
  );
  return 0;
}

module.exports = {
  TARGETS,
  VERSION_LABEL,
  tolerantRegex,
  gapKeep,
  stripTags,
  evalString,
  evalJson,
  evalField,
  leftoverSnippets,
  guardedWhere,
  loadApiModules,
  run,
};

if (require.main === module) {
  (async () => {
    const { PrismaClient } = require('@prisma/client');
    const prisma = new PrismaClient({ errorFormat: 'minimal' });
    try {
      process.exitCode = await run({ prisma, mods: loadApiModules() });
    } catch (err) {
      console.error(`ERROR: ${err.message}`);
      process.exitCode = 1;
    } finally {
      await prisma.$disconnect();
    }
  })();
}
