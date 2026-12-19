/**
 * One-off setup (plans/qshot-store/PLAN.md 6.3): finish the store `qshot`
 * through the OWNER API, the same calls the dashboard makes. No database
 * access. Runs after qshot-store-create.js, from the API directory (it shares
 * qshot-store-lib.js).
 *
 * STEPS (each reads first and skips what is already as wanted):
 *   trader    trader details from the catalogue, only when the store has none.
 *   theme     QShot colours and fonts merged over theme_customizations.
 *   logo      logo and favicon from --assets (logo.svg, favicon.png|svg);
 *             a field that is already set is kept.
 *   settings  cookie consent on, storefront cache off, and the checkout keys
 *             of the plan (phone, cart, shipping early, legal links, no
 *             customer accounts).
 *   return    external site, return URL, labels, focused storefront, goods
 *             look. A new or changed site URL needs the owner password again
 *             (and --totp-code with 2FA): sent in that request only.
 *   images    images with alt text (en + ar) for products without an image.
 *   prices    price and former price of products without variants, when they
 *             differ from the catalogue. Variant prices are never changed.
 *   packs     quantity offers of the catalogue (one bundle per product).
 *   transit   delivery days of the shipping methods (matched by zone
 *             countries and cost), when they differ from the catalogue.
 *   policies  handling days and return policies, when they differ from the
 *             catalogue.
 *   legal     terms, returns, privacy and shipping pages as DRAFTS from the
 *             platform templates. With --publish-legal all four are published
 *             instead: the drafts must exist, approvals.legal_texts must be
 *             true, and the seller must be Swedish (the templates are written
 *             for Swedish law).
 *   verify    read only: markets app and default market (noindex, Arabic),
 *             both languages, prices, shipping quotes, profiles, legal
 *             status. A failed check gives exit code 1.
 *
 * A step whose answer is still `null` in the catalogue is BLOCKED; --apply
 * refuses to start with a blocked step (choose the others with --only).
 *
 * NEVER TOUCHED: payment keys, domain, 2FA, go-live, notification emails.
 *
 *   node scripts/ops/qshot-store-setup.js --expect-env=local --api=<base> --catalog=<file> --assets=<dir> --password-stdin < <access file>
 *   ... --apply                     write
 *   ... --only=legal --publish-legal --apply
 *
 * Options:
 *   --expect-env=local|production  required; compared with the --api host.
 *   --api=<base>        required, e.g. the API base URL ending in /api.
 *   --catalog=<file>    required.
 *   --password-stdin    required: the operator redirects the access file of
 *                       qshot-store-create.js. The script opens no password
 *                       file; password and tokens are never printed.
 *   --email=<address>   default: the login email line of that input.
 *   --assets=<dir>      logo / favicon and the images named in the catalogue.
 *   --only=<a,b>        run only these steps.
 *   --totp-code=<code>  2FA code for step `return`.
 *   --backup-dir=<dir>  default see backup-dir.js. Before the first write the
 *                       old values go to qshot-store-setup-<UTC>.before.json.
 */
const fs = require('fs');
const path = require('path');
const { resolveBackupDir, checkBackupDir } = require('./backup-dir');
const lib = require('./qshot-store-lib');

const { STORE_SLUG, LOCALES, PRIMARY_LOCALE, NONE, isObj, isText, cents } = lib;

// Token names: multi-stores-web/src/themes/types.ts (ColorTokens). The brand
// blue #529eff is too light for white text, so it is not used as a fill.
const COLORS = {
  primary: '#0d1442',
  primaryContrast: '#ffffff',
  secondary: '#f5f7ff',
  secondaryContrast: '#0d1442',
  accent: '#2560cc',
  accentContrast: '#ffffff',
  background: '#ffffff',
  surface: '#f5f7ff',
  text: '#0d1442',
  muted: '#3c4570',
  link: '#2560cc',
  price: '#0d1442',
};
const FONTS = { heading: 'Urbanist', body: 'Manrope' };
const ARABIC_FONTS = { heading: 'Cairo', body: 'Cairo' };
const CHECKOUT = {
  after_add_to_cart: 'cart',
  phone_required: true,
  show_shipping_early: true,
  checkout_legal_links: true,
  no_customer_accounts: true,
};
const STORE_FLAGS = { consent_required: true, cache_enabled: false };
const LEGAL_SLUGS = ['terms', 'refund', 'privacy', 'shipping'];
const LEGAL_LABEL = 'qshot-store-setup: approved texts';
const LEGAL_TEMPLATE_COUNTRY = 'SE';
const LABEL_MAX = 60;
const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
const MIME = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const STEP_NAMES = ['trader', 'theme', 'logo', 'settings', 'return', 'images', 'prices', 'packs', 'transit', 'policies', 'legal', 'verify'];

const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const show = (v) => (v === undefined || v === null || v === '' ? '(none)' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Key order does not matter: jsonb returns the keys in its own order. */
function sorted(v) {
  if (Array.isArray(v)) return v.map(sorted);
  if (!isObj(v)) return v ?? null;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]));
}

/** `Password: ...` / `... email: ...` lines of the access file, or one bare line. */
function parseCredentials(raw) {
  const lines = raw.replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const find = (re) => lines.map((l) => re.exec(l)).find(Boolean)?.[1] || '';
  const password = find(/^password\s*[:=]\s*(.+)$/i) || (lines.length === 1 ? lines[0] : '');
  if (!password) throw new Error('No password on standard input (expected a "Password: ..." line).');
  return { password, email: find(/^(?:dashboard login )?email\s*[:=]\s*(.+)$/i) };
}

// ── API client ──────────────────────────────────────────────────

function createClient(base, fetchImpl) {
  const secrets = new Set();
  let token = '';
  const redact = (text) => {
    let out = String(text);
    for (const s of secrets) if (s) out = out.split(s).join('[redacted]');
    return out;
  };
  async function call(method, route, { body, form, silent } = {}) {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetchImpl(`${base}${route}`, { method, headers, body: form || (body === undefined ? undefined : JSON.stringify(body)) });
    } catch (err) {
      throw new Error(`${method} ${route}: network error (${err.cause?.code || err.message})`);
    }
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`${method} ${route} -> HTTP ${res.status}${silent ? '' : `: ${redact(text.slice(0, 600))}`}`);
      err.status = res.status;
      throw err;
    }
    if (!text) return null;
    const json = JSON.parse(text);
    return isObj(json) && 'success' in json && 'data' in json ? json.data : json;
  }
  return {
    secrets,
    redact,
    get: (route) => call('GET', route),
    put: (route, body) => call('PUT', route, { body }),
    post: (route, body) => call('POST', route, { body }),
    async login(email, password) {
      let data;
      try {
        data = await call('POST', '/auth/login', { body: { email, password }, silent: true });
      } catch (err) {
        throw new Error(err.status ? `Sign-in failed (HTTP ${err.status}).` : err.message);
      }
      if (!isText(data?.access_token)) throw new Error('Sign-in gave no access token (an account with 2FA cannot sign in here).');
      secrets.add(data.access_token);
      if (isText(data.refresh_token)) secrets.add(data.refresh_token);
      token = data.access_token;
    },
    async upload(file, folder) {
      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(file)], { type: MIME[path.extname(file).toLowerCase()] }), path.basename(file));
      const data = await call('POST', `/uploads?folder=${folder}`, { form });
      if (!isText(data?.url)) throw new Error(`Upload of ${path.basename(file)} returned no url`);
      return data.url;
    },
  };
}

function checkFile(file) {
  if (!MIME[path.extname(file).toLowerCase()]) throw new Error(`${file}: file type is not accepted`);
  const { size } = fs.statSync(file);
  if (!size || size > UPLOAD_MAX_BYTES) throw new Error(`${file}: empty or larger than 50 MB`);
  return file;
}

// ── Pure parts ──────────────────────────────────────────────────

function themeNext(current) {
  const cur = isObj(current) ? current : {};
  const typo = isObj(cur.typography) ? cur.typography : {};
  return {
    ...cur,
    colors: { ...(isObj(cur.colors) ? cur.colors : {}), ...COLORS },
    typography: {
      ...typo,
      fontFamily: { ...(isObj(typo.fontFamily) ? typo.fontFamily : {}), ...FONTS },
      fontFamilyArabic: { ...(isObj(typo.fontFamilyArabic) ? typo.fontFamilyArabic : {}), ...ARABIC_FONTS },
    },
  };
}

/** Checkout keys of step `return`; throws on a malformed catalogue. */
function returnWanted(catalog) {
  const e = isObj(catalog.store?.external_site) ? catalog.store.external_site : {};
  const bad = (what) => new Error(`store.external_site.${what}`);
  let site;
  try {
    site = new URL(e.url);
  } catch {
    throw bad('url is not a URL');
  }
  if (site.protocol !== 'https:' || site.pathname !== '/' || site.search || site.hash || site.port || site.username) throw bad('url must be an https origin without a path');
  if (!isText(e.return_path) || !/^\/(?!\/)/.test(e.return_path)) throw bad('return_path must start with one "/"');
  for (const p of e.return_path.match(/\{[^}]*\}/g) || []) if (!lib.RETURN_PLACEHOLDERS.includes(p)) throw bad(`return_path: unknown placeholder ${p}`);
  for (const key of ['back_label', 'return_label']) {
    for (const l of LOCALES) if (!isText(e[key]?.[l]) || e[key][l].length > LABEL_MAX) throw bad(`${key}.${l} must be 1..${LABEL_MAX} characters`);
  }
  return {
    // The API stores the WHATWG form (trailing slash on an origin).
    external_site_url: site.href,
    return_url: `${site.origin}${e.return_path}`,
    return_mode: 'button',
    back_label: e.back_label,
    return_label: e.return_label,
    external_focus: true,
    focus_product_layout: 'goods',
  };
}

/** Keys of `want` that the stored checkout settings do not hold yet. */
function settingsDiff(stored, want) {
  const s = isObj(stored) ? stored : {};
  return Object.keys(want).filter((k) => !same(s[k], want[k]));
}

/** The pack price becomes a fixed discount on single price times quantity. */
function packOffers(product) {
  return [...product.quantity_offers]
    .sort((a, b) => a.quantity - b.quantity)
    .map((o, i) => ({
      quantity: o.quantity,
      ...(o.percent !== undefined
        ? { discount_type: 'PERCENTAGE', discount_value: o.percent }
        : { discount_type: 'FIXED', discount_value: (cents(product.price) * o.quantity - cents(o.pack_price)) / 100 }),
      sort_order: i,
      translations: LOCALES.map((locale) => ({ locale, title: o.title[locale] })),
    }));
}

const titlesKey = (offers) =>
  JSON.stringify(
    [...(offers || [])]
      .sort((a, b) => a.quantity - b.quantity)
      .map((o) => LOCALES.map((l) => (o.translations || []).find((t) => t.locale === l)?.title ?? null)),
  );

const offersKey = (offers) =>
  JSON.stringify((offers || []).map((o) => [o.quantity, o.discount_type, cents(o.discount_value)]).sort((a, b) => a[0] - b[0]));

function policiesWanted(catalog) {
  const days = catalog.shipping.handling_days;
  const r = catalog.returns;
  return {
    ...(days === NONE ? {} : { handling: { min_days: days.min, max_days: days.max } }),
    ...(r.policies.length ? { returns: r.policies } : {}),
    ...(r.personalized_no_returns && r.policies.length ? { personalized_no_returns: true } : {}),
  };
}

// ── Steps: each returns { change, lines, blocked?, before?, apply? } ──

function createSteps(x) {
  const { client, catalog, assets } = x;
  const questions = new Map((catalog._meta?.open_questions || []).map((q) => [q.id, q.question]));
  const open = (where, id) => `[${id}] ${where} is not decided${questions.get(id) ? `: ${questions.get(id)}` : ''}`;
  const skip = (...lines) => ({ change: false, lines });
  const blocked = (...lines) => ({ change: false, blocked: true, lines });
  const storeUrl = '/stores/my/store';

  async function ownProducts() {
    const all = [];
    for (let page = 1; page <= 50; page++) {
      const res = await client.get(`/products/mine?limit=100&page=${page}`);
      const rows = Array.isArray(res) ? res : res?.data || [];
      all.push(...rows);
      if (!rows.length || page >= Number(res?.meta?.totalPages || 1)) break;
    }
    return new Map(all.flatMap((p) => (p.translations || []).filter((t) => t.slug).map((t) => [t.slug, p])));
  }

  /** Published catalogue products with their store row. */
  async function publishedRows() {
    const products = catalog.products || [];
    const undecided = products.filter((p) => typeof p.publish !== 'boolean').map((p) => open(`product ${p.slug}: publish`, 'I1'));
    if (undecided.length) return { undecided };
    const own = await ownProducts();
    const rows = products.filter((p) => p.publish).map((p) => ({ p, row: own.get(p.slug) }));
    const missing = rows.filter((r) => !r.row).map((r) => `product ${r.p.slug} is not in the store: run qshot-store-create.js first`);
    return { undecided: missing, rows };
  }

  return {
    async trader() {
      const store = await client.get(storeUrl);
      if (isObj(store.trader_details) && isText(store.trader_details.legal_name)) return skip('the store has trader details, kept');
      const t = lib.readTrader(catalog.store?.trader_details);
      if (t.problems.length) return blocked(`trader details are not valid: ${t.problems.join(', ')}`);
      if (!t.details) return blocked(open(`trader details (${t.missing.join(', ')})`, 'I4'));
      return {
        change: true,
        lines: ['trader details: (none) -> catalogue values'],
        before: { trader_details: store.trader_details ?? null },
        apply: () => client.put('/stores/my/trader-details', t.details),
      };
    },

    async theme() {
      const store = await client.get(storeUrl);
      const legacy = ['primaryColor', 'secondaryColor', 'fontFamily', 'typography'].filter((k) => store.theme_config?.[k]);
      const notes = legacy.length ? [`NOTE: theme_config holds ${legacy.join(', ')}, which win over these tokens; clear them in the dashboard`] : [];
      const cur = store.theme_customizations;
      if (same(cur, themeNext(cur))) return skip('already as wanted', ...notes);
      const lines = Object.entries(COLORS).filter(([k, v]) => cur?.colors?.[k] !== v).map(([k, v]) => `colors.${k}: ${show(cur?.colors?.[k])} -> ${v}`);
      return {
        change: true,
        lines: [...lines, `fonts: ${FONTS.heading} / ${FONTS.body}, Arabic ${ARABIC_FONTS.body}`, ...notes],
        before: { theme_customizations: cur ?? null },
        apply: async () => client.put('/stores/my/theme-selection', { theme_customizations: themeNext((await client.get(storeUrl)).theme_customizations) }),
      };
    },

    async logo() {
      const store = await client.get(storeUrl);
      const lines = [];
      const todo = [];
      for (const [field, folder, names] of [
        ['logo_url', 'logos', ['logo.svg', 'logo.png']],
        ['favicon_url', 'favicons', ['favicon.png', 'favicon.svg']],
      ]) {
        if (store[field]) lines.push(`${field}: already set, kept`);
        else {
          const file = assets && names.map((n) => path.join(assets, n)).find((f) => fs.existsSync(f));
          if (!file) return blocked(`${field}: no ${names.join(' or ')} in --assets`);
          todo.push({ field, folder, file: checkFile(file) });
          lines.push(`${field}: upload ${path.basename(file)}`);
        }
      }
      if (!todo.length) return skip(...lines);
      return {
        change: true,
        lines,
        before: { logo_url: store.logo_url ?? null, favicon_url: store.favicon_url ?? null },
        async apply() {
          const body = {};
          for (const t of todo) body[t.field] = await client.upload(t.file, t.folder);
          await client.put(storeUrl, body);
        },
      };
    },

    async settings() {
      const store = await client.get(storeUrl);
      const keys = settingsDiff(store.checkout_settings, CHECKOUT);
      const flags = Object.keys(STORE_FLAGS).filter((k) => store[k] !== STORE_FLAGS[k]);
      if (!keys.length && !flags.length) return skip('already as wanted');
      return {
        change: true,
        lines: [
          ...flags.map((k) => `${k}: ${show(store[k])} -> ${STORE_FLAGS[k]}`),
          ...keys.map((k) => `checkout_settings.${k}: ${show(store.checkout_settings?.[k])} -> ${CHECKOUT[k]}`),
        ],
        before: { ...Object.fromEntries(flags.map((k) => [k, store[k] ?? null])), checkout_settings: store.checkout_settings ?? null },
        async apply() {
          const fresh = await client.get(storeUrl);
          await client.put(storeUrl, { ...STORE_FLAGS, checkout_settings: { ...(fresh.checkout_settings || {}), ...CHECKOUT } });
          const left = settingsDiff((await client.get(storeUrl)).checkout_settings, CHECKOUT);
          if (left.length) throw new Error(`not saved: ${left.join(', ')}`);
        },
      };
    },

    async return() {
      const want = returnWanted(catalog);
      const store = await client.get(storeUrl);
      const keys = settingsDiff(store.checkout_settings, want);
      if (!keys.length) return skip('already as wanted');
      return {
        change: true,
        lines: [
          ...keys.map((k) => `checkout_settings.${k}: ${show(store.checkout_settings?.[k])} -> ${show(want[k])}`),
          ...(keys.includes('external_site_url') ? ['the owner password is sent again in this request (new site URL)'] : []),
        ],
        before: { checkout_settings: store.checkout_settings ?? null },
        async apply() {
          const fresh = await client.get(storeUrl);
          const body = { checkout_settings: { ...(fresh.checkout_settings || {}), ...want } };
          if (settingsDiff(fresh.checkout_settings, want).includes('external_site_url')) {
            body.current_password = x.password;
            if (x.totpCode) body.totp_code = x.totpCode;
          }
          await client.put(storeUrl, body);
          const left = settingsDiff((await client.get(storeUrl)).checkout_settings, want);
          if (left.length) throw new Error(`not saved: ${left.join(', ')}`);
        },
      };
    },

    async images() {
      const { undecided, rows } = await publishedRows();
      if (undecided.length) return blocked(...undecided);
      const lines = [];
      const todo = [];
      const missing = [];
      for (const { p, row } of rows) {
        if (row.images?.length) {
          lines.push(`${p.slug}: has an image, kept`);
          continue;
        }
        const files = p.images.map((i) => ({ ...i, path: assets ? path.join(assets, i.file) : '' }));
        for (const i of files) {
          if (i.path && fs.existsSync(i.path)) checkFile(i.path);
          else missing.push(`${p.slug}: ${i.file} is not in --assets`);
        }
        todo.push({ id: row.id, slug: p.slug, files });
        lines.push(`${p.slug}: upload ${files.map((f) => f.file).join(', ')}`);
      }
      if (missing.length) return blocked(...missing);
      if (!todo.length) return skip(...lines);
      return {
        change: true,
        lines,
        before: { products_without_image: todo.map((t) => t.id) },
        async apply() {
          for (const t of todo) {
            // Re-checked right before the write.
            if ((await client.get(`/products/${t.id}/images`))?.length) continue;
            const images = [];
            for (const [n, f] of t.files.entries()) {
              const { [PRIMARY_LOCALE]: alt, ...others } = f.alt;
              images.push({ url: await client.upload(f.path, 'products'), alt_text: alt, alt_translations: others, is_featured: n === 0 });
            }
            await client.put(`/products/${t.id}`, { images });
          }
        },
      };
    },

    async prices() {
      const { undecided, rows } = await publishedRows();
      if (undecided.length) return blocked(...undecided);
      const invalid = lib.validateCatalog(catalog, { phase: 'catalog' }).problems.filter((m) => /: (price|compare_at_price)/.test(m));
      if (invalid.length) return blocked(...invalid);
      const lines = [];
      const todo = [];
      for (const { p, row } of rows) {
        if (Array.isArray(p.variants) && p.variants.length) {
          lines.push(`${p.slug}: has variants, kept`);
          continue;
        }
        const stored = await client.get(`/products/${row.id}`);
        const former = stored.compare_at_price === null || stored.compare_at_price === undefined ? null : Number(stored.compare_at_price);
        const wantFormer = p.compare_at_price === NONE ? null : p.compare_at_price;
        const priceSame = cents(stored.base_price) === cents(p.price);
        const formerSame = former === null || wantFormer === null ? former === wantFormer : cents(former) === cents(wantFormer);
        if (priceSame && formerSame) {
          lines.push(`${p.slug}: price as wanted`);
          continue;
        }
        if (!priceSame) lines.push(`${p.slug}: CHANGE price ${show(stored.base_price)} -> ${p.price}`);
        if (!formerSame) lines.push(`${p.slug}: CHANGE former price ${show(former)} -> ${show(wantFormer)}`);
        todo.push({ id: row.id, slug: p.slug, before: { base_price: stored.base_price, compare_at_price: former }, body: { base_price: p.price, compare_at_price: wantFormer } });
      }
      if (!todo.length) return skip(...lines, 'nothing to change');
      return {
        change: true,
        lines,
        before: { prices: todo.map((t) => ({ id: t.id, slug: t.slug, ...t.before })) },
        async apply() {
          for (const t of todo) await client.put(`/products/${t.id}`, t.body);
        },
      };
    },

    async packs() {
      const { undecided, rows } = await publishedRows();
      if (undecided.length) return blocked(...undecided);
      const missing = rows.filter(({ p }) => !Array.isArray(p.quantity_offers)).map(({ p }) => open(`product ${p.slug}: quantity_offers`, 'I2'));
      if (missing.length) return blocked(...missing);
      const invalid = lib.validateCatalog(catalog, { phase: 'catalog' }).problems.filter((m) => /quantity_offers|pack of/.test(m));
      if (invalid.length) return blocked(...invalid);
      const bundles = (await client.get('/bundles?limit=100'))?.data || [];
      const lines = [];
      const todo = [];
      const retitle = [];
      for (const { p, row } of rows) {
        const found = bundles.find((b) => (b.products || []).some((bp) => bp.product_id === row.id));
        if (found) {
          const want = packOffers(p);
          const equal = offersKey(found.offers) === offersKey(want);
          if (equal && titlesKey(found.offers) !== titlesKey(want)) {
            // Same discounts, other titles: the offers are replaced with the
            // same values (cart and order lines keep their prices; their
            // offer link is set to null by the schema).
            retitle.push({ id: found.id, offers: want });
            lines.push(`${p.slug}: CHANGE offer titles ${titlesKey(found.offers)} -> ${titlesKey(want)}`);
          } else {
            lines.push(`${p.slug}: has an offer, kept${equal ? '' : ' (DIFFERS from the catalogue)'}`);
          }
        } else if (p.quantity_offers.length) {
          todo.push({ p, row });
          lines.push(`${p.slug}: CREATE packs ${p.quantity_offers.map((o) => (o.percent !== undefined ? `${o.quantity} at ${o.percent}% off` : `${o.quantity} for ${o.pack_price}`)).join(', ')}`);
        }
      }
      if (!todo.length && !retitle.length) return skip(...lines, 'nothing to create');
      return {
        change: true,
        lines,
        before: { bundles: bundles.map((b) => b.id) },
        async apply() {
          for (const r of retitle) await client.put(`/bundles/${r.id}`, { offers: r.offers });
          for (const { p, row } of todo) {
            await client.post('/bundles', {
              status: 'ACTIVE',
              translations: LOCALES.map((locale) => ({ locale, name: p.texts[locale].title })),
              offers: packOffers(p),
              product_ids: [row.id],
            });
          }
        },
      };
    },

    async transit() {
      const zones = catalog.shipping?.zones;
      if (!Array.isArray(zones)) return blocked(open('shipping.zones', 'I5'));
      const profiles = (await client.get('/shipping/profiles')) || [];
      const profile = profiles.find((x) => x.name === catalog.shipping.profile_name) || (profiles.length === 1 ? profiles[0] : null);
      if (!profile) return blocked(`shipping profile "${catalog.shipping.profile_name}" is not in the store: run qshot-store-create.js first`);
      const countriesKey = (list) => [...(list || [])].sort().join();
      const lines = [];
      const todo = [];
      for (const z of zones) {
        const zone = (profile.zones || []).find((x) => countriesKey(x.countries) === countriesKey(z.countries));
        if (!zone) return blocked(`zone ${z.name}: no store zone with the same countries (not changed)`);
        for (const m of z.methods) {
          const hits = (zone.methods || []).filter((x) => cents(x.base_cost) === cents(m.cost));
          if (hits.length !== 1) return blocked(`zone ${z.name}: ${hits.length} store methods cost ${m.cost}, expected one (not changed)`);
          const [stored] = hits;
          const label = `${z.name} / ${m.name[PRIMARY_LOCALE]}`;
          if (stored.estimated_days_min === m.transit_days_min && stored.estimated_days_max === m.transit_days_max) {
            lines.push(`${label}: transit days as wanted`);
            continue;
          }
          lines.push(`${label}: CHANGE transit days ${show(stored.estimated_days_min)}-${show(stored.estimated_days_max)} -> ${m.transit_days_min}-${m.transit_days_max}`);
          todo.push({
            id: stored.id,
            before: { estimated_days_min: stored.estimated_days_min ?? null, estimated_days_max: stored.estimated_days_max ?? null },
            body: { estimated_days_min: m.transit_days_min, estimated_days_max: m.transit_days_max },
          });
        }
      }
      if (!todo.length) return skip(...lines, 'nothing to change');
      return {
        change: true,
        lines,
        before: { methods: todo.map((t) => ({ id: t.id, ...t.before })) },
        async apply() {
          for (const t of todo) await client.put(`/shipping/methods/${t.id}`, t.body);
        },
      };
    },

    async policies() {
      const s = catalog.shipping || {};
      const r = catalog.returns || {};
      const missing = [];
      if (s.handling_days === null || s.handling_days === undefined) missing.push(open('shipping.handling_days', 'I5'));
      if (!Array.isArray(r.policies)) missing.push(open('returns.policies', 'I10'));
      if (typeof r.personalized_no_returns !== 'boolean') missing.push(open('returns.personalized_no_returns', 'I10'));
      if (missing.length) return blocked(...missing);
      const days = s.handling_days;
      if (days !== NONE && !(Number.isInteger(days.min) && Number.isInteger(days.max) && days.min >= 0 && days.min <= days.max && days.max <= 30)) {
        return blocked('shipping.handling_days must be { "min", "max" } in whole days, 0..30, or "none"');
      }
      const want = policiesWanted(catalog);
      const store = await client.get(storeUrl);
      if (!Object.keys(want).length) return skip(store.merchant_policies ? 'the store has policies and the catalogue decides none, kept' : 'decided: nothing');
      if (store.merchant_policies && same(store.merchant_policies, want)) return skip('merchant policies as wanted');
      return {
        change: true,
        lines: [`merchant policies: ${show(store.merchant_policies)} -> ${JSON.stringify(want)}`],
        before: { merchant_policies: store.merchant_policies ?? null },
        apply: () => client.put('/stores/my/merchant-policies', want),
      };
    },

    async legal() {
      const store = await client.get(storeUrl);
      const list = await client.get('/stores/my/legal-pages');
      const pages = LEGAL_SLUGS.map((slug) => (list?.pages || []).find((p) => p.slug === slug) || { slug, state: 'none' });
      const lines = pages.map((p) => `${p.slug}: ${p.state}${p.state === 'draft' && p.page_system !== 'v2' ? ' (empty legacy page)' : ''}`);
      const before = { legal_pages: pages.map((p) => ({ slug: p.slug, state: p.state, page_id: p.page_id ?? null })) };
      // qshot-store-create.js seeds empty legacy static pages; the API lists
      // them as drafts. They hold no text and cannot be published here, so the
      // template page is still missing (it takes over from the legacy row).
      const none = pages.filter((p) => p.state === 'none' || (p.state === 'draft' && p.page_system !== 'v2'));

      if (x.publishLegal) {
        const drafts = pages.filter((p) => p.state === 'draft' && p.page_system === 'v2');
        if (!none.length && !drafts.length) return skip(...lines, 'all published');
        if (none.length) return blocked(...lines, 'create the drafts first (without --publish-legal) and have them approved');
        if (catalog.approvals?.legal_texts !== true) return blocked(...lines, open('approvals.legal_texts', 'I10'));
        if (store.trader_details?.country !== LEGAL_TEMPLATE_COUNTRY) return blocked(...lines, 'the templates follow Swedish law and the seller is not Swedish: publish the seller\'s own texts in the dashboard');
        return {
          change: true,
          lines: [...lines, `PUBLISH: ${drafts.map((p) => p.slug).join(', ')}`],
          before,
          async apply() {
            for (const p of drafts) await client.post(`/v2/pages/${p.page_id}/publish`, { label: LEGAL_LABEL });
          },
        };
      }
      if (!none.length) return skip(...lines);
      // The template is filled with the trader details once, at creation.
      const trader = isText(store.trader_details?.legal_name) || x.willWriteTrader();
      if (!trader) return blocked(...lines, open('trader details (the templates are filled with them)', 'I4'));
      return {
        change: true,
        lines: [...lines, `CREATE DRAFT from template: ${none.map((p) => p.slug).join(', ')} (not published; text needs approval)`],
        before,
        async apply() {
          for (const p of none) await client.post(`/stores/my/legal-pages/${p.slug}/from-template`, {});
        },
      };
    },
  };
}

// ── Verify (read only) ──────────────────────────────────────────

async function verify(client, catalog) {
  const ok = [];
  const failed = [];
  const check = (pass, text) => (pass ? ok : failed).push(text);
  const store = await client.get('/stores/my/store');
  // Noindex and the buyer's language on the order exist only through the markets app.
  const markets = ((await client.get('/stores/my/apps')) || []).find((a) => a.key === 'markets');
  const marketsOn = Boolean(markets?.available && markets?.enabled);
  check(marketsOn, 'store app markets is on');
  if (marketsOn) {
    const main = ((await client.get('/markets')) || []).find((m) => m.is_default);
    check(main?.indexing === 'NEVER', `default market: indexing ${main?.indexing} = NEVER`);
    for (const l of LOCALES) check(main?.default_locale === l || (main?.locales || []).includes(l), `default market: language ${l}`);
  }
  const own = [];
  for (let page = 1; page <= 50; page++) {
    const res = await client.get(`/products/mine?limit=100&page=${page}`);
    own.push(...(res?.data || []));
    if (page >= Number(res?.meta?.totalPages || 1)) break;
  }
  for (const p of own.filter((r) => r.requires_shipping !== false)) {
    check(Boolean(p.shipping_profile_id), `product ${p.translations?.[0]?.slug || p.id}: shipping profile`);
  }
  const published = (catalog.products || []).filter((p) => p.publish === true);
  check(published.length > 0, 'the catalogue has published products');
  let first = null;
  for (const p of published) {
    for (const l of LOCALES) {
      const row = await client.get(`/storefront/${STORE_SLUG}/products/${p.slug}?locale=${l}`).catch((err) => ({ error: err.message }));
      if (row.error) {
        failed.push(`${p.slug} ${l}: ${row.error}`);
        continue;
      }
      first = first || { p, id: row.id };
      const tr = (row.translations || []).find((t) => t.locale === l) || (row.translations || [])[0] || row;
      check(tr.title === p.texts[l].title, `${p.slug} ${l}: title`);
      check(cents(row.base_price) === cents(p.price), `${p.slug} ${l}: price ${row.base_price} = catalogue ${p.price}`);
    }
  }
  const zones = Array.isArray(catalog.shipping?.zones) ? catalog.shipping.zones : [];
  if (first && zones.length) {
    const quote = (country_code) =>
      client.post('/shipping/estimate', { product_ids: [first.id], country_code, item_count: 1, subtotal: first.p.price, locale: PRIMARY_LOCALE, store_id: store.id });
    for (const z of zones) {
      const res = await quote(z.countries[0]);
      for (const m of z.methods) {
        const free = m.free_threshold !== NONE && cents(first.p.price) >= cents(m.free_threshold);
        const got = (res?.methods || []).find((q) => q.name === m.name.en);
        check(res?.available === true && got && cents(got.cost) === (free ? 0 : cents(m.cost)), `quote ${z.countries[0]} "${m.name.en}" = ${free ? 0 : m.cost}`);
      }
    }
    // Antarctica: never sold to, so it stands for "a country not listed".
    const listed = zones.some((z) => z.countries.includes('AQ'));
    if (!listed) check((await quote('AQ'))?.available === false, 'an unlisted country gets no shipping');
  } else failed.push('shipping quote not checked: no readable product or no zones');
  const legal = await client.get('/stores/my/legal-pages');
  for (const slug of LEGAL_SLUGS) {
    const state = (legal?.pages || []).find((p) => p.slug === slug)?.state || 'none';
    check(state === 'published', `legal page ${slug}: ${state}`);
  }
  return { ok, failed };
}

// ── Main ────────────────────────────────────────────────────────

async function main(argv, deps = {}) {
  const log = deps.log || console.log;
  const args = lib.parseArgs(argv, {
    values: ['expect-env', 'api', 'catalog', 'email', 'assets', 'only', 'totp-code', 'backup-dir'],
    flags: ['apply', 'publish-legal', 'password-stdin'],
  });
  const apply = Boolean(args.apply);
  const base = lib.assertApiEnv(args['expect-env'], args.api);
  const names = args.only ? args.only.split(',').map((n) => n.trim()) : STEP_NAMES;
  const unknown = names.filter((n) => !STEP_NAMES.includes(n));
  if (unknown.length) throw new Error(`--only: unknown step ${unknown.join(', ')}; known: ${STEP_NAMES.join(', ')}`);
  if (args['publish-legal'] && !names.includes('legal')) throw new Error('--publish-legal needs the step legal.');
  if (args.assets && !fs.existsSync(args.assets)) throw new Error(`--assets: ${args.assets} does not exist`);
  const { catalog } = lib.readCatalog(args.catalog);
  if (!args['password-stdin']) throw new Error('--password-stdin is required: redirect the access file into the script.');

  const client = createClient(base, deps.fetch || fetch);
  const creds = parseCredentials(deps.stdin ? deps.stdin() : fs.readFileSync(0, 'utf8'));
  client.secrets.add(creds.password);
  if (args['totp-code']) client.secrets.add(args['totp-code']);
  const email = (args.email || creds.email).toLowerCase();
  if (!lib.EMAIL_RE.test(email)) throw new Error('--email=<owner email> is required (none on standard input).');

  const applied = [];
  try {
    log(`${apply ? 'APPLY' : 'DRY RUN'} on ${args['expect-env']} (${base}) as ${email}`);
    await client.login(email, creds.password);
    const store = await client.get('/stores/my/store');
    if (store?.slug !== STORE_SLUG) throw new Error(`This account owns store "${store?.slug}", not "${STORE_SLUG}"; nothing written.`);

    // Every step is planned before the first write.
    const plans = [];
    const steps = createSteps({
      client,
      catalog,
      assets: args.assets ? path.resolve(args.assets) : null,
      password: creds.password,
      totpCode: args['totp-code'],
      publishLegal: Boolean(args['publish-legal']),
      willWriteTrader: () => plans.some((p) => p.name === 'trader' && p.change),
    });
    for (const name of STEP_NAMES.filter((n) => names.includes(n) && n !== 'verify')) {
      const plan = { name, ...(await steps[name]()) };
      plans.push(plan);
      log(`[${name}] ${plan.change ? 'CHANGE' : plan.blocked ? 'BLOCKED' : 'skip'}`);
      for (const line of plan.lines) log(`    ${client.redact(line)}`);
    }
    const stuck = plans.filter((p) => p.blocked).map((p) => p.name);
    const todo = plans.filter((p) => p.change);
    if (apply && stuck.length) throw new Error(`Blocked: ${stuck.join(', ')}. Nothing written; decide the values or choose the other steps with --only.`);
    if (apply && todo.length) {
      const dir = resolveBackupDir({ argv, env: deps.env || process.env });
      const dirCheck = checkBackupDir(dir);
      if (!dirCheck.ok) throw new Error(dirCheck.error);
      const now = new Date().toISOString();
      const file = path.join(dir, `qshot-store-setup-${now.replace(/[:.]/g, '')}.before.json`);
      const before = Object.fromEntries(todo.map((p) => [p.name, p.before ?? null]));
      fs.writeFileSync(file, client.redact(JSON.stringify({ kind: 'qshot-store-setup', created_at: now, store_id: store.id, before }, null, 2)), { mode: 0o600, flag: 'wx' });
      log(`Old values: ${file}`);
      for (const p of todo) {
        try {
          await p.apply();
        } catch (err) {
          throw new Error(`step ${p.name} failed: ${err.message}. Already applied: ${applied.join(', ') || 'none'}.`);
        }
        applied.push(p.name);
        log(`[${p.name}] saved`);
      }
    }
    let failed = 0;
    if (names.includes('verify')) {
      const res = await verify(client, catalog);
      log(`[verify] ${res.ok.length} passed, ${res.failed.length} failed`);
      for (const f of res.failed) log(`    FAILED: ${client.redact(f)}`);
      failed = res.failed.length;
    }
    if (!apply) log('Dry run: nothing written. Re-run with --apply to write.');
    return { applied, blocked: stuck, failed };
  } catch (err) {
    throw new Error(client.redact(err.message));
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((res) => {
      if (res.failed) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(`ERROR: ${err.message}`);
      process.exitCode = 1;
    });
}

module.exports = { main, createClient, COLORS, themeNext, returnWanted, settingsDiff, packOffers, policiesWanted, parseCredentials, verify, CHECKOUT };
