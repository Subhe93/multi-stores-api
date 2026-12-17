/**
 * One-off setup (plans/qshot-store/PLAN.md 6.2): create the DRAFT store
 * `qshot` with its owner, shipping, collections and products from the
 * catalogue JSON. qshot.com stays the public site; its Buy buttons link to
 * this store, so every product slug equals the English path of the card page.
 *
 * The catalogue (client-stores/qshot/catalog.json) is client material and is
 * NOT in this repo. `null` in it means "not decided": the run stops and
 * prints the question. No price, currency, country, tax or cost has a default.
 *
 * CREATED (only what is missing; an existing row is never updated):
 *   - Owner User (CREATOR, ACTIVE, verified, bcrypt 12) + Creator. The
 *     password is generated and goes ONLY to the access file (mode 0600,
 *     must not exist). It is never printed and never in the report.
 *   - Store (INDEPENDENT, DRAFT) the way StoresService.create builds one:
 *     languages en + ar, six static pages, default market (default locale en,
 *     locales [ar], indexing NEVER).
 *   - Store apps `markets` (noindex and the buyer's language depend on it)
 *     and, with --with-fields, `personalization`.
 *   - One shipping profile with zones and methods, BEFORE the products.
 *   - Collections, products (always with shipping_profile_id), variants,
 *     personalisation fields.
 * Images, pack offers, theme, legal pages and checkout settings are written
 * by qshot-store-setup.js. Payments, domain and go-live are never scripted.
 *
 *   node scripts/ops/qshot-store-create.js --expect-env=local --catalog=<file> --owner-email=x@y.z --only=store             (dry run)
 *   node scripts/ops/qshot-store-create.js --expect-env=local --catalog=<file> --platform-category=<slug|id> --with-fields --apply
 *   node scripts/ops/qshot-store-create.js --expect-env=local --rollback=<report.json> [--apply]
 *
 * Options:
 *   --expect-env=local|production  required; compared with the loaded environment.
 *   --only=store|catalog     store = the DRAFT shell alone (no price needed);
 *                            catalog = the store must exist already.
 *                            Without it: both in one transaction.
 *   --owner-email=<address>  required while the store does not exist.
 *   --platform-category=<v>  slug or id of the platform Category of the products.
 *   --with-fields            also create the personalisation fields.
 *   --access-file=<path>     default <backup dir>/qshot-access.txt.
 *   --backup-dir=<dir>       default see backup-dir.js.
 *
 * --apply writes <backup dir>/qshot-store-create-<UTC>.before.json (state
 * found plus every id about to be created) before the transaction and
 * ...<UTC>.report.json after it. Take a database dump first as well.
 *
 * --rollback deletes the rows of one report by id. Refused as soon as the
 * store has an order, has been LIVE, or holds products of another run.
 *
 * Run from the API directory with the environment loaded.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveBackupDir, checkBackupDir } = require('./backup-dir');
const lib = require('./qshot-store-lib');

const { STORE_SLUG, LOCALES, PRIMARY_LOCALE, NONE, isObj, cents } = lib;

// Same cost as PASSWORD_BCRYPT_COST in src/modules/auth/auth.service.ts.
const BCRYPT_COST = 12;
const MARKETS_APP = 'markets';
const FIELDS_APP = 'personalization';
// Mandatory legacy static pages, as StoresService.create seeds them.
const STATIC_SEED = [
  ['ABOUT', 'about'],
  ['CONTACT', 'contact'],
  ['PRIVACY_POLICY', 'privacy-policy'],
  ['TERMS', 'terms'],
  ['SHIPPING_POLICY', 'shipping-policy'],
  ['RETURN_POLICY', 'return-policy'],
];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Insert order: parents before children (foreign keys).
const ORDER = [
  'user',
  'creator',
  'store',
  'storeLanguageConfig',
  'staticPage',
  'market',
  'storeApp',
  'shippingProfile',
  'shippingZone',
  'shippingMethod',
  'creatorCategory',
  'creatorCategoryTranslation',
  'product',
  'productTranslation',
  'productVariant',
  'productCreatorCategory',
  'productCustomField',
  'customFieldTranslation',
];
const newId = () => crypto.randomUUID();

// ── Load (read-only) ────────────────────────────────────────────

async function loadState(db, catalog) {
  const store = await db.store.findUnique({
    where: { slug: STORE_SLUG },
    // Explicit select: secret columns are never read.
    select: {
      id: true,
      creator_id: true,
      status: true,
      store_type: true,
      currency: true,
      tax_pricing_mode: true,
      tax_country: true,
      oss_registered: true,
      language_config: { select: { primary_locale: true, secondary_locales: true } },
      creator: { select: { user_id: true, user: { select: { email: true } } } },
    },
  });
  const empty = { store: null, collections: new Map(), products: new Map(), profile: null, apps: new Map() };
  if (!store) return empty;
  const slugs = (catalog.products || []).map((p) => p.slug);
  const [collections, products, profiles, apps] = [
    await db.creatorCategory.findMany({
      where: { creator_id: store.creator_id, slug: { in: (catalog.collections || []).map((c) => c.slug) } },
      select: { id: true, slug: true },
    }),
    // Every status counts (ARCHIVED too): a slug that exists is never recreated.
    await db.product.findMany({
      where: { creator_id: store.creator_id, translations: { some: { slug: { in: slugs } } } },
      select: {
        id: true,
        status: true,
        base_price: true,
        shipping_profile_id: true,
        translations: { select: { slug: true } },
        _count: { select: { custom_fields: true } },
      },
    }),
    await db.shippingProfile.findMany({
      where: { creator_id: store.creator_id, name: catalog.shipping?.profile_name ?? '' },
      select: { id: true, zones: { select: { countries: true, methods: { select: { base_cost: true, free_threshold: true } } } } },
    }),
    await db.storeApp.findMany({
      where: { store_id: store.id, app_key: { in: [MARKETS_APP, FIELDS_APP] } },
      select: { id: true, app_key: true, available: true, enabled: true },
    }),
  ];
  const bySlug = new Map();
  for (const row of products) for (const t of row.translations) if (slugs.includes(t.slug)) bySlug.set(t.slug, row);
  return {
    store,
    collections: new Map(collections.map((c) => [c.slug, c.id])),
    products: bySlug,
    profile: profiles[0] || null,
    apps: new Map(apps.map((a) => [a.app_key, a])),
  };
}

/** What must not change between the plan and the write. */
const stateKey = (s) =>
  JSON.stringify([
    s.store?.id ?? null,
    [...s.collections.keys()].sort(),
    [...s.products].map(([slug, r]) => [slug, r._count.custom_fields]).sort(),
    s.profile?.id ?? null,
    [...s.apps.keys()].sort(),
  ]);

/** Refuses to mix this catalogue with a store that was set up differently. */
function checkExistingStore(catalog, state, ownerEmail) {
  const s = state.store;
  const c = catalog.store;
  if (ownerEmail && ownerEmail !== (s.creator.user.email || '').toLowerCase()) {
    throw new Error(`Store ${STORE_SLUG} exists and belongs to another owner than --owner-email; stopping.`);
  }
  if (s.store_type !== 'INDEPENDENT') throw new Error(`Store ${STORE_SLUG} is ${s.store_type}, expected INDEPENDENT; stopping.`);
  const differs = [];
  if (s.currency !== c.currency) differs.push(`currency ${s.currency} / ${c.currency}`);
  const mode = c.prices_include_tax ? 'INCLUSIVE' : 'EXCLUSIVE';
  if (s.tax_pricing_mode !== mode) differs.push(`tax mode ${s.tax_pricing_mode} / ${mode}`);
  if (s.tax_country !== c.tax_country) differs.push(`tax country ${s.tax_country} / ${c.tax_country}`);
  // Decides the VAT on cross-border EU orders. A shell made before the answer holds false.
  if (typeof c.oss_registered === 'boolean' && s.oss_registered !== c.oss_registered) {
    differs.push(`OSS registration ${s.oss_registered} / ${c.oss_registered} (change it in the dashboard, tax settings)`);
  }
  const lc = s.language_config;
  if (lc?.primary_locale !== PRIMARY_LOCALE || !LOCALES.slice(1).every((l) => lc.secondary_locales.includes(l))) differs.push('languages');
  if (differs.length) throw new Error(`Store and catalogue differ (store / catalogue): ${differs.join('; ')}. Nothing is written.`);
}

// ── Plan (pure: builds every row with its new id) ───────────────

const zoneKey = (zones) =>
  JSON.stringify(zones.map((z) => [[...z.countries].sort().join(), z.methods.map((m) => [m.cost, m.free]).sort()]).sort());

function fieldRows(catalog, product, productId, add) {
  catalog.field_sets[product.field_set].forEach((f, i) => {
    const id = newId();
    add('productCustomField', {
      id,
      product_id: productId,
      name: f.name,
      type: f.type,
      is_required: f.required,
      ...(f.type === 'SELECT' ? { options: f.options.map((o) => o.value) } : {}),
      ...(f.max_length ? { validation_rules: { max_length: f.max_length } } : {}),
      ...(f.show_when
        ? { conditions: { match: 'all', rules: [{ source: 'field', key: f.show_when.field, op: 'eq', value: f.show_when.equals }] } }
        : {}),
      sort_order: i,
    });
    for (const locale of LOCALES) {
      add('customFieldTranslation', {
        id: newId(),
        field_id: id,
        locale,
        label: f.label[locale],
        ...(f.note ? { note: f.note[locale] } : {}),
        ...(f.type === 'SELECT' ? { option_labels: Object.fromEntries(f.options.map((o) => [o.value, o.label[locale]])) } : {}),
      });
    }
  });
}

function buildPlan(catalog, state, { only, withFields, ownerEmail, passwordHash, categoryId, now }) {
  const rows = {};
  const add = (model, row) => (rows[model] = rows[model] || []).push(row);
  const lines = [];
  const differences = [];
  const s = catalog.store;
  const createStore = !state.store;
  const storeId = createStore ? newId() : state.store.id;
  const creatorId = createStore ? newId() : state.store.creator_id;
  const userId = createStore ? newId() : state.store.creator.user_id;

  if (createStore) {
    add('user', { id: userId, email: ownerEmail, password_hash: passwordHash, role: 'CREATOR', status: 'ACTIVE', email_verified_at: now });
    add('creator', {
      id: creatorId,
      user_id: userId,
      display_name: s.name,
      onboarding_profile: { account_kind: 'independent', country: s.tax_country, completed_at: now.toISOString() },
    });
    const trader = lib.readTrader(s.trader_details).details;
    add('store', {
      id: storeId,
      creator_id: creatorId,
      slug: STORE_SLUG,
      name: s.name,
      // Localized store name (title, legal pages), as the dashboard stores it.
      theme_config: s.name_ar ? { translations: { ar: { name: s.name_ar } } } : {},
      store_type: 'INDEPENDENT',
      currency: s.currency,
      status: 'DRAFT',
      is_active: false,
      tax_pricing_mode: s.prices_include_tax ? 'INCLUSIVE' : 'EXCLUSIVE',
      display_prices_incl_tax: s.prices_include_tax,
      tax_country: s.tax_country,
      ...(typeof s.oss_registered === 'boolean' ? { oss_registered: s.oss_registered } : {}),
      ...(trader ? { trader_details: { ...trader, completed_at: now.toISOString() } } : {}),
    });
    add('storeLanguageConfig', { id: newId(), store_id: storeId, primary_locale: PRIMARY_LOCALE, secondary_locales: LOCALES.slice(1), fallback_locale: PRIMARY_LOCALE });
    STATIC_SEED.forEach(([type, slug], i) =>
      add('staticPage', { id: newId(), store_id: storeId, type, slug, is_required: true, sort_order: i + 1, status: 'DRAFT' }),
    );
    // As MarketsService.ensureDefaultMarket, plus indexing NEVER.
    add('market', {
      id: newId(),
      store_id: storeId,
      key: 'default',
      name: s.name,
      countries: [],
      default_locale: PRIMARY_LOCALE,
      locales: LOCALES.slice(1),
      currency: s.currency,
      is_default: true,
      status: 'LIVE',
      price_rule: { mode: 'convert', source: 'manual', rate: 1 },
      indexing: 'NEVER',
    });
    lines.push(`store ${STORE_SLUG}: CREATE (INDEPENDENT, DRAFT, ${s.currency}, en + ar, tax ${s.tax_country} ${s.prices_include_tax ? 'inclusive' : 'exclusive'}), owner ${ownerEmail}`);
    if (typeof s.oss_registered !== 'boolean') lines.push('OSS registration: not decided [I4], stored as false; a later run stops when the answer is true');
  } else {
    lines.push(`store ${storeId} (${state.store.status}): exists, kept as it is`);
  }

  const app = (key) => {
    const row = state.apps.get(key);
    if (row) lines.push(`store app ${key}: exists (enabled)`);
    else {
      add('storeApp', { id: newId(), store_id: storeId, app_key: key, available: true, enabled: true, settings: {}, enabled_at: now, enabled_by: userId });
      lines.push(`store app ${key}: CREATE (available + enabled)`);
    }
  };
  app(MARKETS_APP);

  const fieldTargets = [];
  if (only !== 'store') {
    // Shipping first: a product without a profile ships free to every country.
    let profileId = state.profile?.id;
    const wantedZones = catalog.shipping.zones;
    if (profileId) {
      const found = zoneKey(state.profile.zones.map((z) => ({
        countries: z.countries,
        methods: z.methods.map((m) => ({ cost: cents(m.base_cost), free: m.free_threshold === null ? null : cents(m.free_threshold) })),
      })));
      const want = zoneKey(wantedZones.map((z) => ({
        countries: z.countries,
        methods: z.methods.map((m) => ({ cost: cents(m.cost), free: m.free_threshold === NONE ? null : cents(m.free_threshold) })),
      })));
      if (found !== want) differences.push('shipping zones, costs or thresholds differ from the catalogue (not changed)');
      lines.push(`shipping profile "${catalog.shipping.profile_name}": exists, kept as it is`);
    } else {
      profileId = newId();
      add('shippingProfile', { id: profileId, creator_id: creatorId, name: catalog.shipping.profile_name, is_default: true });
      for (const z of wantedZones) {
        const zoneId = newId();
        const first = z.methods[0];
        const legacy = (m) => ({
          base_cost: m.cost,
          per_item_cost: 0,
          free_threshold: m.free_threshold === NONE ? null : m.free_threshold,
          estimated_days_min: m.transit_days_min,
          estimated_days_max: m.transit_days_max,
        });
        add('shippingZone', { id: zoneId, profile_id: profileId, name: z.name, countries: z.countries, ...legacy(first) });
        z.methods.forEach((m, i) =>
          add('shippingMethod', { id: newId(), zone_id: zoneId, name: m.name[PRIMARY_LOCALE], translations: m.name, type: 'DELIVERY', ...legacy(m), is_active: true, sort_order: i }),
        );
        lines.push(`shipping zone "${z.name}": CREATE, ${z.countries.length} countries (${z.countries.join(' ')}), ${z.methods.map((m) => `${m.name.en} ${m.cost} ${s.currency}`).join(', ')}`);
      }
    }

    const collectionIds = new Map(state.collections);
    (catalog.collections || []).forEach((c, i) => {
      if (collectionIds.has(c.slug)) return;
      const id = newId();
      collectionIds.set(c.slug, id);
      add('creatorCategory', { id, creator_id: creatorId, slug: c.slug, sort_order: i, is_active: true });
      for (const locale of LOCALES) add('creatorCategoryTranslation', { id: newId(), creator_category_id: id, locale, name: c.name[locale] });
      lines.push(`collection ${c.slug}: CREATE`);
    });

    catalog.products.forEach((p, i) => {
      if (p.publish !== true) {
        lines.push(`product ${p.slug}: skipped (publish is false)`);
        return;
      }
      const wantsFields = withFields && p.field_set !== NONE;
      const existing = state.products.get(p.slug);
      if (existing) {
        const notes = [`exists (${existing.status}), skipped`];
        if (cents(existing.base_price) !== cents(p.price)) differences.push(`price of ${p.slug}: store ${Number(existing.base_price)}, catalogue ${p.price} (not changed)`);
        if (!existing.shipping_profile_id) differences.push(`${p.slug} has NO shipping profile: it ships free to every country; set it in the dashboard`);
        if (wantsFields && existing._count.custom_fields === 0) {
          fieldTargets.push(existing.id);
          fieldRows(catalog, p, existing.id, add);
          notes.push('fields: CREATE');
        }
        lines.push(`product ${p.slug}: ${notes.join(', ')}`);
        return;
      }
      const id = newId();
      const collectionId = collectionIds.get(p.collection);
      const options = p.variants.length ? p.variant_options : [];
      add('product', {
        id,
        creator_id: creatorId,
        category_id: categoryId,
        product_type: 'TRADITIONAL',
        base_price: p.price,
        ...(p.compare_at_price === NONE ? {} : { compare_at_price: p.compare_at_price }),
        sku: p.sku,
        track_inventory: p.stock.track,
        stock_quantity: p.stock.track && !p.variants.length ? p.stock.quantity : null,
        max_per_order: p.max_per_order === NONE ? null : p.max_per_order,
        ...(options.length ? { variant_option_config: options.map((o) => ({ name: o.name, style: 'text', values: o.values })) } : {}),
        shipping_profile_id: profileId,
        requires_shipping: true,
        status: 'PUBLISHED',
        primary_creator_category_id: collectionId,
      });
      for (const locale of LOCALES) {
        const t = p.texts[locale];
        const labels = {};
        for (const o of options) {
          const l = isObj(o.labels) ? o.labels[locale] : null;
          if (locale === PRIMARY_LOCALE || !isObj(l)) continue;
          if (l.name) labels.names = { ...labels.names, [o.name]: l.name };
          if (isObj(l.values)) labels.values = { ...labels.values, [o.name]: l.values };
        }
        add('productTranslation', {
          id: newId(),
          product_id: id,
          locale,
          title: t.title,
          description: lib.composeDescription(catalog, p, locale),
          slug: p.slug,
          meta_title: t.meta_title,
          meta_desc: t.meta_desc,
          short_description: t.short_description,
          email_note: p.email_note === NONE ? null : p.email_note[locale],
          ...(Object.keys(labels).length ? { variant_option_labels: labels } : {}),
        });
      }
      for (const v of p.variants) {
        add('productVariant', {
          id: newId(),
          product_id: id,
          sku: v.sku,
          price_adjustment: (cents(v.price) - cents(p.price)) / 100,
          stock_quantity: p.stock.track ? v.quantity : null,
          is_active: true,
          options: v.options,
        });
      }
      add('productCreatorCategory', { product_id: id, creator_category_id: collectionId, sort_order: i });
      if (wantsFields) {
        fieldTargets.push(id);
        fieldRows(catalog, p, id, add);
      }
      lines.push(`product ${p.slug} "${p.texts.en.title}": CREATE ${p.price} ${s.currency}, ${p.variants.length || 'no'} variant(s)${wantsFields ? ', with fields' : ''}`);
    });
    if (fieldTargets.length) app(FIELDS_APP);
  }
  return { rows, lines, differences, createStore, storeId, creatorId, userId };
}

/** Every id of the plan, for the report and the rollback (no other data). */
function createdIds(plan) {
  const ids = (model) => (plan.rows[model] || []).map((r) => r.id);
  return {
    user: ids('user')[0] ?? null,
    store: ids('store')[0] ?? null,
    store_apps: ids('storeApp'),
    shipping_profiles: ids('shippingProfile'),
    collections: ids('creatorCategory'),
    products: (plan.rows.product || []).map((r) => r.id),
    custom_fields: ids('productCustomField'),
  };
}

// ── Database helpers ────────────────────────────────────────────

async function resolveCategory(db, value, log) {
  if (value) {
    const row = await db.category.findFirst({
      where: UUID_RE.test(value) ? { id: value } : { slug: value },
      select: { id: true, slug: true, is_active: true },
    });
    if (row) return row;
  }
  const rows = await db.category.findMany({ where: { is_active: true }, select: { slug: true }, orderBy: { slug: 'asc' } });
  log(`Platform categories: ${rows.map((r) => r.slug).join(', ') || '(none)'}`);
  throw new Error(value ? `Platform category "${value}" not found.` : '--platform-category=<slug|id> is required to create products.');
}

async function checkSkus(db, plan) {
  const skus = (plan.rows.productVariant || []).map((v) => v.sku);
  if (!skus.length) return;
  const taken = await db.productVariant.findMany({ where: { sku: { in: skus } }, select: { sku: true } });
  if (taken.length) throw new Error(`SKU already in use: ${taken.map((t) => t.sku).join(', ')}`);
}

async function revalidate(target, log) {
  if (!target.base || !target.secret) return log('Revalidation skipped (STOREFRONT_URL / REVALIDATE_SECRET not set).');
  try {
    const res = await fetch(`${target.base}/api/revalidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-revalidate-secret': target.secret },
      body: JSON.stringify({ slug: STORE_SLUG }),
    });
    return log(`Revalidation: HTTP ${res.status}`);
  } catch (err) {
    return log(`Revalidation failed: ${err.message}`);
  }
}

const TX = { timeout: 120000, maxWait: 10000 };
const lock = (tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('qshot-store-create'))`;

// ── Rollback ────────────────────────────────────────────────────

async function rollback(db, file, apply, log) {
  let report;
  try {
    report = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (err) {
    throw new Error(`Report ${file} cannot be read: ${err.code || 'not JSON'}`);
  }
  const ids = report.created;
  if (report.kind !== 'qshot-store-create' || !isObj(ids)) throw new Error('This file is not a report of qshot-store-create.js.');
  const run = async (tx) => {
    if (apply) await lock(tx);
    const store = await tx.store.findUnique({ where: { slug: STORE_SLUG }, select: { id: true, creator_id: true, status: true, went_live_at: true } });
    if (!store || store.id !== report.store_id) throw new Error('The store of this report does not exist (already rolled back?).');
    if (store.status !== 'DRAFT' || store.went_live_at) throw new Error(`The store is ${store.status} or has been live: pause it, never delete it.`);
    const orders = await tx.order.count({ where: { store_id: store.id } });
    if (orders) throw new Error(`The store has ${orders} order(s): pause it, never delete it.`);
    if (ids.store) {
      const others = await tx.product.count({ where: { creator_id: store.creator_id, id: { notIn: ids.products } } });
      if (others) throw new Error(`The store holds ${others} product(s) of another run: roll that report back first (or delete them in the dashboard).`);
    }
    if (ids.shipping_profiles.length) {
      const users = await tx.product.count({ where: { shipping_profile_id: { in: ids.shipping_profiles }, id: { notIn: ids.products } } });
      if (users) throw new Error(`${users} other product(s) use the shipping profile of this report; they would ship free. Stopping.`);
    }
    log(`Rollback of ${path.basename(file)}: ${ids.products.length} product(s), ${ids.shipping_profiles.length} shipping profile(s), ${ids.collections.length} collection(s)${ids.store ? ', the store and its owner' : ''}`);
    if (!apply) return;
    const del = (model, list) => (list.length ? tx[model].deleteMany({ where: { id: { in: list } } }) : null);
    await del('productCustomField', ids.custom_fields);
    await del('product', ids.products);
    await del('shippingProfile', ids.shipping_profiles);
    await del('creatorCategory', ids.collections);
    await del('storeApp', ids.store_apps);
    // Cascades Creator -> Store -> pages, market, languages.
    if (ids.user) await del('user', [ids.user]);
  };
  if (!apply) {
    await run(db);
    log('Dry run. Re-run with --apply to delete. Uploaded files are not removed.');
    return;
  }
  await db.$transaction(run, TX);
  log('Rolled back.');
}

// ── Main ────────────────────────────────────────────────────────

async function main(argv, env = process.env, deps = {}) {
  const log = deps.log || console.log;
  const args = lib.parseArgs(argv, {
    values: ['expect-env', 'catalog', 'owner-email', 'platform-category', 'only', 'access-file', 'backup-dir', 'rollback'],
    flags: ['apply', 'with-fields'],
  });
  const apply = Boolean(args.apply);
  const withFields = Boolean(args['with-fields']);
  const only = args.only;
  if (only && only !== 'store' && only !== 'catalog') throw new Error('--only must be store or catalog.');
  const ownerEmail = (args['owner-email'] || '').toLowerCase();
  if (ownerEmail && !lib.EMAIL_RE.test(ownerEmail)) throw new Error('--owner-email is not an email address.');
  // Both before @prisma/client is loaded (it reads .env for missing values).
  const target = lib.assertDatabaseEnv(args['expect-env'], env);
  const reval = { base: env.STOREFRONT_URL, secret: env.REVALIDATE_SECRET };
  log(`${apply ? 'APPLY' : 'DRY RUN'} on ${args['expect-env']} (${target})`);

  // Catalogue first: a missing answer stops the run before a connection opens.
  let catalog;
  let sha256;
  if (!args.rollback) {
    ({ catalog, sha256 } = lib.readCatalog(args.catalog));
    const findings = lib.validateCatalog(catalog, { phase: only === 'store' ? 'store' : 'catalog', withFields });
    if (lib.reportFindings(findings, log)) throw new Error('The catalogue is not complete; nothing was read from or written to the database.');
  }

  let db = deps.prisma;
  if (!db) {
    const { PrismaClient } = require('@prisma/client');
    // Minimal errors: a failed create must not print its data (password hash).
    db = new PrismaClient({ errorFormat: 'minimal', datasourceUrl: env.DATABASE_URL });
  }
  try {
    if (args.rollback) return await rollback(db, args.rollback, apply, log);

    const backupDir = resolveBackupDir({ argv, env });
    const dirCheck = checkBackupDir(backupDir);
    if (!dirCheck.ok) throw new Error(dirCheck.error);
    if (dirCheck.warning) log(`WARNING: ${dirCheck.warning}`);
    const now = new Date();
    const base = path.join(backupDir, `qshot-store-create-${now.toISOString().replace(/[:.]/g, '')}`);
    const accessFile = args['access-file'] || path.join(backupDir, 'qshot-access.txt');

    const state = await loadState(db, catalog);
    if (state.store) checkExistingStore(catalog, state, ownerEmail);
    else {
      if (only === 'catalog') throw new Error(`--only=catalog, but store ${STORE_SLUG} does not exist.`);
      if (!ownerEmail) throw new Error('--owner-email=<address> is required: the store does not exist yet.');
      const taken = await db.user.findFirst({ where: { email: { equals: ownerEmail, mode: 'insensitive' } }, select: { id: true } });
      if (taken) throw new Error('An account with this email already exists; pick another --owner-email.');
      if (fs.existsSync(accessFile)) throw new Error(`Access file ${accessFile} already exists; move it away first.`);
    }
    // Without `markets` the store host loses noindex and the buyer's language.
    for (const key of withFields ? [MARKETS_APP, FIELDS_APP] : [MARKETS_APP]) {
      const row = state.apps.get(key);
      if (row && !(row.available && row.enabled)) throw new Error(`Store app ${key} is switched off: enable it in the dashboard first.`);
    }
    const toCreate = only === 'store' ? [] : catalog.products.filter((p) => p.publish === true && !state.products.has(p.slug));
    const category = toCreate.length ? await resolveCategory(db, args['platform-category'], log) : null;

    let password = null;
    let passwordHash = 'dry-run';
    if (apply && !state.store) {
      password = crypto.randomBytes(24).toString('base64url');
      passwordHash = await require('bcrypt').hash(password, BCRYPT_COST);
    }
    const plan = buildPlan(catalog, state, { only, withFields, ownerEmail, passwordHash, categoryId: category?.id, now });
    await checkSkus(db, plan);
    const counts = Object.fromEntries(ORDER.map((m) => [m, (plan.rows[m] || []).length]).filter(([, n]) => n));
    log('Plan:');
    plan.lines.forEach((l) => log(`  ${l}`));
    plan.differences.forEach((d) => log(`DIFFERENCE: ${d}`));
    log(`Rows to create: ${JSON.stringify(counts)}`);
    if (!Object.keys(counts).length) return void log('Nothing to create.');
    if (!apply) return void log('Dry run. Re-run with --apply to write.');

    const report = {
      kind: 'qshot-store-create',
      created_at: now.toISOString(),
      catalog_sha256: sha256,
      store_id: plan.storeId,
      before: {
        store_existed: !plan.createStore,
        collections: Object.fromEntries(state.collections),
        products: Object.fromEntries([...state.products].map(([slug, r]) => [slug, { id: r.id, status: r.status, base_price: Number(r.base_price) }])),
      },
      created: createdIds(plan),
      counts,
      differences: plan.differences,
    };
    fs.writeFileSync(`${base}.before.json`, JSON.stringify({ ...report, status: 'planned, not confirmed' }, null, 2), { mode: 0o600, flag: 'wx' });
    log(`State before the run and planned ids: ${base}.before.json`);

    if (password) {
      // Written before the transaction, so a committed store always has its password on disk.
      fs.mkdirSync(path.dirname(path.resolve(accessFile)), { recursive: true });
      const text = [
        `QShot store (${STORE_SLUG}), created ${now.toISOString()}`,
        `Dashboard login email: ${ownerEmail}`,
        `Password: ${password}`,
        'Change the password after the first sign-in and turn on 2FA.',
        '',
      ].join('\n');
      fs.writeFileSync(accessFile, text, { mode: 0o600, flag: 'wx' });
    }
    try {
      await db.$transaction(async (tx) => {
        await lock(tx);
        if (stateKey(await loadState(tx, catalog)) !== stateKey(state)) throw new Error('The store changed since the plan was made; run again.');
        for (const model of ORDER) if (plan.rows[model]) await tx[model].createMany({ data: plan.rows[model] });
        if (deps.beforeCommit) await deps.beforeCommit(tx);
      }, TX);
    } catch (err) {
      if (password) {
        // Drop the access file only when the owner is certainly not there.
        const owner = await db.user.findUnique({ where: { id: plan.userId }, select: { id: true } }).catch(() => 'unknown');
        if (owner === null) fs.rmSync(accessFile, { force: true });
        else log(`The result of the write is not certain: access file ${accessFile} is kept; check the store.`);
      }
      throw err;
    }
    fs.writeFileSync(`${base}.report.json`, JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
    log(`Report (needed for --rollback): ${base}.report.json`);
    if (password) log(`Owner access written to ${accessFile} (mode 0600).`);
    await revalidate(reval, log);
    return void log('Done.');
  } finally {
    if (!deps.prisma) await db.$disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main, buildPlan, ORDER };
