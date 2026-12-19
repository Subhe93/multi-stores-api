/**
 * Shared, side-effect free parts of the QShot store scripts
 * (qshot-store-create.js, qshot-store-setup.js and
 * prisma/scripts/seed-qshot-email-templates.ts): arguments, the environment
 * guard and the catalogue reader (client-stores/qshot/catalog.json, outside
 * git).
 *
 * Catalogue rule: `null` = NOT DECIDED (the scripts stop and print the open
 * question), `[]` or "none" = decided: nothing. No business value has a
 * default here.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REAL_STORE_SLUG = 'qshot';
const TEST_STORE_SLUG = 'qshot-test';

/**
 * Store the scripts work on: `qshot`, or the separate trial store when the
 * run sets QSHOT_STORE_SLUG=qshot-test. The catalogue must name the same
 * slug, so trial values can never reach the real store or the other way.
 */
function resolveStoreSlug(env) {
  const slug = env.QSHOT_STORE_SLUG || REAL_STORE_SLUG;
  if (slug !== REAL_STORE_SLUG && slug !== TEST_STORE_SLUG) throw new Error(`QSHOT_STORE_SLUG must be ${REAL_STORE_SLUG} or ${TEST_STORE_SLUG}`);
  return slug;
}

const STORE_SLUG = resolveStoreSlug(process.env);
const LOCALES = ['en', 'ar'];
const PRIMARY_LOCALE = 'en';
const SKU_PREFIX = 'QSHOT-';
const NONE = 'none';
const PLATFORM_DOMAIN = 'shopsdoor.com';
const RETURN_PLACEHOLDERS = ['{order_number}', '{locale}'];

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FIELD_NAME_RE = /^[a-z][a-z0-9_]{0,47}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FIELD_TYPES = ['TEXT', 'TEXTAREA', 'FILE', 'SELECT'];
// Tags the product HTML may use (a subset of the creator HTML allow-list:
// the rows are written directly, so the text is checked here).
const HTML_TAG_RE = /<\/?([a-z0-9]+)((?:\s[^<>]*)?)>/gi;
const HTML_TAGS = new Set(['p', 'h2', 'h3', 'ul', 'ol', 'li', 'a', 'strong', 'em', 'br']);
const HREF_ATTR_RE = /^\s+href="https?:\/\/[^"\s<>]+"$/;
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];
// Destinations that commonly have no postal code; the checkout requires one.
const NO_POSTCODE = new Set(['AE', 'QA', 'HK', 'YE', 'SY', 'LY', 'AO', 'BS', 'GH', 'JM', 'PA', 'UG', 'ZW']);
const TRADER_KEYS = ['legal_name', 'org_number', 'address_line1', 'postal_code', 'city', 'country', 'phone', 'support_email'];

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
/** Amounts are compared and computed in hundredths. */
const cents = (v) => Math.round(Number(v) * 100);
const isMoney = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e8 && Math.abs(v * 100 - Math.round(v * 100)) < 1e-6;
const isCount = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

// ── Arguments ───────────────────────────────────────────────────

/** Strict `--name=value` / `--flag` parser; an unknown argument stops the run. */
function parseArgs(argv, { values = [], flags = [] }) {
  const out = {};
  for (const a of argv) {
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(a);
    if (m && m[2] === undefined && flags.includes(m[1])) out[m[1]] = true;
    else if (m && m[2] !== undefined && values.includes(m[1])) {
      if (!m[2].trim()) throw new Error(`--${m[1]} needs a value.`);
      out[m[1]] = m[2].trim();
    } else throw new Error(`Unknown argument: ${a.split('=')[0]}`);
  }
  return out;
}

// ── Environment guard ───────────────────────────────────────────

const isLoopback = (host) => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host);
const isPlatformHost = (host) => host === PLATFORM_DOMAIN || host.endsWith(`.${PLATFORM_DOMAIN}`);

function hostOf(raw) {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function checkExpectValue(expected) {
  if (expected !== 'local' && expected !== 'production') {
    throw new Error('--expect-env=local|production is required.');
  }
}

/**
 * `production` = STOREFRONT_URL is on the platform domain; `local` = database
 * and storefront are on this machine and NODE_ENV is not production;
 * anything else is `unknown` and refused. The connection string itself is
 * never part of a message (it holds a password).
 */
function detectDatabaseEnv(env) {
  const db = hostOf(env.DATABASE_URL || '');
  if (!db) return 'unset';
  const site = (env.STOREFRONT_URL || '').trim();
  if (site && isPlatformHost(hostOf(site))) return 'production';
  if (isLoopback(db) && (!site || isLoopback(hostOf(site))) && env.NODE_ENV !== 'production') return 'local';
  return 'unknown';
}

/**
 * Throws unless the loaded environment is the expected one. Returns host and
 * database name for the log. Must run BEFORE @prisma/client is loaded: the
 * client fills a missing DATABASE_URL from a .env file by itself.
 */
function assertDatabaseEnv(expected, env) {
  checkExpectValue(expected);
  const found = detectDatabaseEnv(env);
  if (found === 'unset') throw new Error('DATABASE_URL is not set (or not a URL) in the environment; load it first.');
  if (found !== expected) throw new Error(`--expect-env=${expected}, but the loaded environment looks like "${found}"; stopping.`);
  const url = new URL(env.DATABASE_URL);
  return `${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}`;
}

/** Same guard for the owner API: the base URL decides. */
function assertApiEnv(expected, base) {
  checkExpectValue(expected);
  if (!base) throw new Error('--api=<base url> is required (no default).');
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new Error('--api is not a URL.');
  }
  if (url.username || url.password) throw new Error('--api must not carry credentials.');
  const host = url.hostname.toLowerCase();
  let found = 'unknown';
  if (isLoopback(host)) found = 'local';
  else if (isPlatformHost(host) && url.protocol === 'https:') found = 'production';
  if (found !== expected) throw new Error(`--expect-env=${expected}, but --api looks like "${found}"; stopping.`);
  return url.href.replace(/\/+$/, '');
}

// ── Catalogue ───────────────────────────────────────────────────

function readCatalog(file) {
  if (!file) throw new Error('--catalog=<file> is required (client-stores/qshot/catalog.json).');
  let raw;
  try {
    raw = fs.readFileSync(path.resolve(file), 'utf8').replace(/^﻿/, '');
  } catch (err) {
    throw new Error(`Catalogue ${file} cannot be read: ${err.code || err.message}`);
  }
  let catalog;
  try {
    catalog = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Catalogue ${file} is not valid JSON: ${err.message}`);
  }
  if (!isObj(catalog)) throw new Error(`Catalogue ${file} must hold a JSON object.`);
  return { catalog, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

/** Collects malformed values (problems), open questions and warnings. */
class Findings {
  constructor(catalog) {
    this.problems = [];
    this.undecided = [];
    this.warnings = [];
    this.questions = new Map();
    const open = isObj(catalog._meta) && Array.isArray(catalog._meta.open_questions) ? catalog._meta.open_questions : [];
    for (const q of open) if (isObj(q)) this.questions.set(q.id, q.question);
  }

  problem(where, text) {
    this.problems.push(`${where}: ${text}`);
  }

  /** True when the value is decided; otherwise records the open question. */
  decided(value, where, question) {
    if (value !== null && value !== undefined) return true;
    this.undecided.push({ where, question, text: this.questions.get(question) || '' });
    return false;
  }

  /** Approvals count only as `true`. */
  approved(value, where, question) {
    return this.decided(value === true ? true : null, where, question);
  }

  /** Only the object rows of a list; any other entry is a problem with its position. */
  rows(list, where) {
    if (!Array.isArray(list)) return [];
    list.forEach((row, i) => {
      if (!isObj(row)) this.problem(`${where}[${i}]`, 'must be an object');
    });
    return list.filter(isObj);
  }

  /** A `{en, ar}` text map. */
  texts(map, where, question, max = 5000) {
    if (!this.decided(map, where, question)) return false;
    if (!isObj(map)) {
      this.problem(where, 'must be { "en": ..., "ar": ... }');
      return false;
    }
    let ok = true;
    for (const l of LOCALES) {
      if (!this.decided(map[l], `${where}.${l}`, question)) ok = false;
      else if (!isText(map[l]) || map[l].length > max) {
        this.problem(`${where}.${l}`, `must be a text of 1..${max} characters`);
        ok = false;
      }
    }
    return ok;
  }
}

function checkHtml(html, where, f) {
  if (typeof html !== 'string') return f.problem(where, 'must be a string');
  for (const m of html.matchAll(HTML_TAG_RE)) {
    const tag = m[1].toLowerCase();
    const attrs = m[2] || '';
    if (!HTML_TAGS.has(tag)) f.problem(where, `tag <${tag}> is not allowed`);
    else if (attrs && !(tag === 'a' && HREF_ATTR_RE.test(attrs))) f.problem(where, `attributes are not allowed on <${tag}>`);
  }
  if (/[<>]/.test(html.replace(HTML_TAG_RE, ''))) f.problem(where, 'stray "<" or ">"');
  return undefined;
}

function checkCountry(code, where, f) {
  let name = '';
  if (typeof code === 'string' && /^[A-Z]{2}$/.test(code)) {
    name = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(code) || '';
  }
  // Aliases and unions Intl knows but the checkout does not.
  if (!name || ['UK', 'EU', 'EZ', 'UN', 'ZZ'].includes(code)) f.problem(where, `"${code}" is not an ISO 3166 country code`);
}

/** Trader details: complete (writable), empty / partial (left out), or malformed. */
function readTrader(raw) {
  const t = isObj(raw) ? raw : {};
  const missing = TRADER_KEYS.filter((k) => !isText(t[k]));
  if (t.business_type !== 'company' && t.business_type !== 'private') missing.push('business_type');
  if (missing.length) return { details: null, missing, problems: [] };
  const problems = [];
  const country = t.country.trim().toUpperCase();
  let org = t.org_number.trim();
  if (!/^[A-Z]{2}$/.test(country)) problems.push('country');
  if (country === 'SE') {
    const { normalizeSwedishOrgNumber, luhnValid } = require('@multi-stores/core/se-id');
    const digits = normalizeSwedishOrgNumber(org);
    if (digits && luhnValid(digits)) org = digits;
    else problems.push('org_number');
  }
  if (!EMAIL_RE.test(t.support_email.trim())) problems.push('support_email');
  if (!/^\+?[0-9 ()-]{5,30}$/.test(t.phone.trim())) problems.push('phone');
  const vat = isText(t.vat_number) && t.vat_number !== NONE ? t.vat_number.trim().toUpperCase().replace(/\s/g, '') : '';
  if (vat && !/^[A-Z]{2}[A-Z0-9]{2,12}$/.test(vat)) problems.push('vat_number');
  const details = {
    legal_name: t.legal_name.trim(),
    business_type: t.business_type,
    org_number: org,
    ...(vat ? { vat_number: vat } : {}),
    address_line1: t.address_line1.trim(),
    ...(isText(t.address_line2) ? { address_line2: t.address_line2.trim() } : {}),
    postal_code: t.postal_code.trim(),
    city: t.city.trim(),
    country,
    phone: t.phone.trim(),
    support_email: t.support_email.trim().toLowerCase(),
  };
  return { details: problems.length ? null : details, missing: [], problems };
}

function checkStore(c, f) {
  const s = isObj(c.store) ? c.store : {};
  const a = isObj(c.approvals) ? c.approvals : {};
  f.approved(a.identity, 'approvals.identity (store name, languages and product slugs)', 'I13');
  if (s.slug !== STORE_SLUG) f.problem('store.slug', `must be "${STORE_SLUG}"`);
  if (!isText(s.name)) f.problem('store.name', 'is missing');
  if (f.decided(s.currency, 'store.currency', 'I3') && !/^[A-Z]{3}$/.test(String(s.currency))) f.problem('store.currency', 'must be an ISO 4217 code');
  if (f.decided(s.prices_include_tax, 'store.prices_include_tax', 'I3') && typeof s.prices_include_tax !== 'boolean') {
    f.problem('store.prices_include_tax', 'must be true or false');
  }
  if (f.decided(s.tax_country, 'store.tax_country', 'I4')) checkCountry(s.tax_country, 'store.tax_country', f);
  if (s.primary_locale !== PRIMARY_LOCALE || JSON.stringify(s.secondary_locales) !== JSON.stringify(LOCALES.slice(1))) {
    f.problem('store languages', 'this script writes exactly en (primary) and ar (secondary)');
  }
  if (s.indexing !== 'NEVER') f.problem('store.indexing', 'must be "NEVER" (qshot.com owns the search results)');
  const trader = readTrader(s.trader_details);
  if (trader.missing.length) f.warnings.push(`trader details incomplete (${trader.missing.join(', ')}): not written; they block go-live [I4]`);
  for (const k of trader.problems) f.problem(`store.trader_details.${k}`, 'is not valid');
}

function checkShipping(c, f) {
  const s = isObj(c.shipping) ? c.shipping : {};
  if (!isText(s.profile_name)) f.problem('shipping.profile_name', 'is missing');
  if (!f.decided(s.zones, 'shipping.zones (countries, methods, cost, transit days)', 'I5')) return;
  if (!Array.isArray(s.zones) || !s.zones.length) {
    f.problem('shipping.zones', 'physical products need at least one zone (without one they ship free to every country)');
    return;
  }
  const taken = new Map();
  s.zones.forEach((z, i) => {
    const at = `shipping.zones[${i}]`;
    if (!isObj(z) || !isText(z.name)) f.problem(at, 'name is missing');
    const countries = isObj(z) ? z.countries : null;
    if (f.decided(countries, `${at}.countries`, 'I5')) {
      if (!Array.isArray(countries) || !countries.length) f.problem(`${at}.countries`, 'needs an explicit list of countries');
      else {
        for (const code of countries) {
          checkCountry(code, `${at}.countries`, f);
          if (taken.has(code)) f.problem(`${at}.countries`, `${code} is already in zone "${taken.get(code)}"`);
          taken.set(code, z.name);
          if (NO_POSTCODE.has(code)) f.warnings.push(`${code} has no postal codes, but the checkout requires one: change C2 is needed before launch`);
        }
      }
    }
    const methods = isObj(z) ? z.methods : null;
    if (!f.decided(methods, `${at}.methods`, 'I5')) return;
    if (!Array.isArray(methods) || !methods.length) {
      f.problem(`${at}.methods`, 'needs at least one method');
      return;
    }
    methods.forEach((m, j) => {
      const mat = `${at}.methods[${j}]`;
      if (!isObj(m)) {
        f.problem(mat, 'must be an object');
        return;
      }
      f.texts(m.name, `${mat}.name`, 'I5', 100);
      if (f.decided(m.cost, `${mat}.cost`, 'I5') && !isMoney(m.cost)) f.problem(`${mat}.cost`, 'must be an amount (0 = free) with at most two decimals');
      if (f.decided(m.free_threshold, `${mat}.free_threshold ("none" = no threshold)`, 'I5') && m.free_threshold !== NONE && !(isMoney(m.free_threshold) && m.free_threshold > 0)) {
        f.problem(`${mat}.free_threshold`, 'must be an amount above 0 or "none"');
      }
      const minOk = f.decided(m.transit_days_min, `${mat}.transit_days_min`, 'I5');
      const maxOk = f.decided(m.transit_days_max, `${mat}.transit_days_max`, 'I5');
      if (minOk && maxOk && !(isCount(m.transit_days_min, 0, 365) && isCount(m.transit_days_max, m.transit_days_min, 365))) {
        f.problem(mat, 'transit days must be whole numbers with min <= max');
      }
    });
  });
}

function checkFieldSets(c, used, f) {
  for (const key of used) {
    const set = isObj(c.field_sets) ? c.field_sets[key] : undefined;
    if (!Array.isArray(set) || !set.length) {
      f.problem(`field_sets.${key}`, 'is missing');
      continue;
    }
    const earlier = new Map();
    for (const field of f.rows(set, `field_sets.${key}`)) {
      const at = `field_sets.${key}.${field.name}`;
      if (!FIELD_NAME_RE.test(String(field.name || ''))) f.problem(at, 'bad field name');
      if (earlier.has(field.name)) f.problem(at, 'duplicate field name');
      if (!FIELD_TYPES.includes(field.type)) f.problem(at, `type must be one of ${FIELD_TYPES.join(', ')}`);
      if (f.decided(field.required, `${at}.required`, field.question || 'I7') && typeof field.required !== 'boolean') f.problem(`${at}.required`, 'must be true or false');
      f.texts(field.label, `${at}.label`, 'I7', 200);
      if (field.note !== undefined) f.texts(field.note, `${at}.note`, 'I7', 500);
      if (field.type === 'TEXT' || field.type === 'TEXTAREA') {
        if (f.decided(field.max_length, `${at}.max_length`, field.question || 'I7') && !isCount(field.max_length, 1, 5000)) f.problem(`${at}.max_length`, 'must be 1..5000');
      }
      if (field.type === 'SELECT') {
        if (!Array.isArray(field.options) || field.options.length < 2) f.problem(`${at}.options`, 'needs at least two options');
        else for (const o of f.rows(field.options, `${at}.options`)) {
          if (!isText(o.value)) f.problem(`${at}.options`, 'an option has no value');
          f.texts(o.label, `${at}.options.${o.value}`, 'I7', 200);
        }
      }
      if (field.show_when !== undefined) {
        const target = isObj(field.show_when) ? earlier.get(field.show_when.field) : undefined;
        const values = target && target.type === 'SELECT' && Array.isArray(target.options) ? target.options.filter(isObj).map((o) => o.value) : [];
        if (!isObj(field.show_when) || !values.includes(field.show_when.equals)) f.problem(`${at}.show_when`, 'must name an option of an earlier SELECT field');
      }
      earlier.set(field.name, field);
    }
  }
}

function checkProduct(p, c, collections, f) {
  const id = `product ${p.slug}`;
  const currencyPrice = (v) => isMoney(v) && v > 0;
  if (!currencyPrice(p.price)) {
    if (f.decided(p.price, `${id}: price`, 'I2')) f.problem(`${id}: price`, 'must be above 0 with at most two decimals');
  }
  if (f.decided(p.compare_at_price, `${id}: compare_at_price ("none" = no former price)`, 'I2') && p.compare_at_price !== NONE && !(isMoney(p.compare_at_price) && p.compare_at_price > p.price)) {
    f.problem(`${id}: compare_at_price`, 'must be "none" or higher than the price');
  }
  if (f.decided(p.max_per_order, `${id}: max_per_order ("none" = no limit)`, 'I2') && p.max_per_order !== NONE && !isCount(p.max_per_order, 1, 9999)) {
    f.problem(`${id}: max_per_order`, 'must be "none" or 1..9999');
  }
  if (!collections.has(p.collection)) f.problem(`${id}: collection`, `"${p.collection}" is not in collections`);

  const t = isObj(p.texts) ? p.texts : {};
  for (const l of LOCALES) {
    const tr = isObj(t[l]) ? t[l] : {};
    for (const [key, max] of [['title', 200], ['short_description', 1000], ['description', 20000], ['meta_title', 255], ['meta_desc', 1000]]) {
      if (!isText(tr[key]) || tr[key].length > max) f.problem(`${id}: texts.${l}.${key}`, `must be a text of 1..${max} characters`);
    }
    if (isText(tr.description)) checkHtml(tr.description, `${id}: texts.${l}.description`, f);
    if (isText(tr.short_description)) checkHtml(tr.short_description, `${id}: texts.${l}.short_description`, f);
  }
  if (p.email_note !== NONE) f.texts(p.email_note, `${id}: email_note ("none" = no note)`, 'I9', 500);

  // Variants: [] = one article.
  const variants = p.variants;
  if (f.decided(variants, `${id}: variants ([] = one article)`, 'I1')) {
    if (!Array.isArray(variants)) f.problem(`${id}: variants`, 'must be a list');
    else if (variants.length) {
      const options = f.rows(p.variant_options, `${id}: variant_options`);
      if (!options.length) f.problem(`${id}: variant_options`, 'is missing');
      for (const o of options) {
        if (!isText(o.name) || !Array.isArray(o.values) || !o.values.length) f.problem(`${id}: variant_options`, 'needs name and values');
      }
      const seen = new Set();
      for (const v of f.rows(variants, `${id}: variants`)) {
        const key = options.map((o) => (isObj(v.options) ? v.options[o.name] : undefined));
        if (!isObj(v.options) || Object.keys(v.options).length !== options.length || options.some((o, i) => !(Array.isArray(o.values) && o.values.includes(key[i])))) {
          f.problem(`${id}: variant ${v.sku}`, 'options do not match variant_options');
        }
        if (seen.has(JSON.stringify(key))) f.problem(`${id}: variant ${v.sku}`, 'the same options twice');
        seen.add(JSON.stringify(key));
        if (f.decided(v.price, `${id}: variant ${v.sku} price`, 'I2') && !currencyPrice(v.price)) f.problem(`${id}: variant ${v.sku}`, 'price must be above 0');
      }
    }
  }
  const stock = p.stock;
  if (f.decided(stock, `${id}: stock`, 'I11')) {
    const list = Array.isArray(variants) && variants.length ? variants.filter(isObj) : [stock];
    if (!isObj(stock) || typeof stock.track !== 'boolean') f.problem(`${id}: stock`, 'must be { "track": false } or { "track": true, "quantity": n }');
    else if (stock.track && list.some((x) => !isCount(x.quantity, 0, 1e6))) f.problem(`${id}: stock`, 'quantity is missing (per variant when there are variants)');
    // The product page reads a simple product as sold out only with a limit per order.
    else if (stock.track && list[0] === stock && p.max_per_order === NONE) f.warnings.push(`${id}: counted stock without max_per_order; the page keeps the buy button active at stock 0`);
  }

  const offers = p.quantity_offers;
  if (f.decided(offers, `${id}: quantity_offers ([] = no packs)`, 'I2')) {
    if (!Array.isArray(offers)) f.problem(`${id}: quantity_offers`, 'must be a list');
    else {
      const seen = new Set();
      for (const o of offers) {
        if (!isObj(o) || !isCount(o.quantity, 2, 9999) || seen.has(o.quantity)) f.problem(`${id}: quantity_offers`, 'each pack needs its own quantity of 2 or more');
        else {
          seen.add(o.quantity);
          if (o.percent !== undefined) {
            // A percentage follows a later price change; a pack price does not.
            if (o.pack_price !== undefined) f.problem(`${id}: pack of ${o.quantity}`, 'give percent or pack_price, not both');
            else if (!(isMoney(o.percent) && o.percent > 0 && o.percent < 100)) f.problem(`${id}: pack of ${o.quantity}`, 'percent must be above 0 and below 100 with at most two decimals');
            else if (currencyPrice(p.price) && (cents(p.price) * (10000 - cents(o.percent))) % 10000 !== 0) {
              // Orders store a unit price with two decimals.
              f.problem(`${id}: pack of ${o.quantity}`, `${o.percent}% off ${p.price} is not a whole cent per unit, so the order total would differ from the page by some cents`);
            }
          } else if (currencyPrice(p.price) && !(isMoney(o.pack_price) && o.pack_price > 0 && cents(o.pack_price) < cents(p.price) * o.quantity)) {
            f.problem(`${id}: pack of ${o.quantity}`, 'pack_price must be above 0 and below the single price times the quantity');
          } else if (currencyPrice(p.price) && cents(o.pack_price) % o.quantity !== 0) {
            // Orders store a unit price with two decimals: a pack of 3 for 50.00
            // shows 50.00 on the page but is charged 3 x 16.67 = 50.01.
            const unit = Math.floor(cents(o.pack_price) / o.quantity);
            const near = [unit, unit + 1].map((u) => ((u * o.quantity) / 100).toFixed(2)).join(' or ');
            f.problem(`${id}: pack of ${o.quantity}`, `pack_price ${o.pack_price} does not divide evenly by ${o.quantity}, so the order total would differ from the page by some cents; use ${near}`);
          }
          f.texts(o.title, `${id}: pack of ${o.quantity} title`, 'I2', 100);
        }
      }
      if (offers.length && Array.isArray(variants) && currencyPrice(p.price) && variants.filter(isObj).some((v) => isMoney(v.price) && cents(v.price) !== cents(p.price))) {
        f.problem(`${id}: quantity_offers`, 'a pack price is not possible when the variants have different prices');
      }
    }
  }
  if (!Array.isArray(p.images) || !p.images.length) f.problem(`${id}: images`, 'needs at least one image');
  else for (const img of f.rows(p.images, `${id}: images`)) {
    if (!isText(img.file) || path.basename(img.file) !== img.file || !IMAGE_EXTS.includes(path.extname(img.file).toLowerCase())) f.problem(`${id}: images`, `bad file name "${img.file}"`);
    f.texts(img.alt, `${id}: image ${img.file} alt`, 'I16', 300);
  }
}

/**
 * Validates the catalogue. `phase: 'store'` checks what the DRAFT shell
 * needs, `'catalog'` the store plus shipping and products. `withFields`
 * includes the personalisation fields. Nothing is thrown: the caller prints
 * the findings and refuses to write while problems or undecided is filled.
 */
function validateCatalog(c, { phase, withFields = false }) {
  const f = new Findings(c);
  checkStore(c, f);
  const products = Array.isArray(c.products) ? c.products : [];
  const published = products.filter((p) => isObj(p) && p.publish === true);
  if (phase === 'store') return { ...pick(f), published, skipped: [] };

  const a = isObj(c.approvals) ? c.approvals : {};
  f.approved(a.product_texts, 'approvals.product_texts (English and Arabic)', 'I13');
  if (f.decided(isObj(c.store) ? c.store.oss_registered : null, 'store.oss_registered', 'I4') && typeof c.store.oss_registered !== 'boolean') {
    f.problem('store.oss_registered', 'must be true or false');
  }
  checkShipping(c, f);

  const collections = new Set();
  for (const col of f.rows(c.collections, 'collections')) {
    if (!SLUG_RE.test(String(col.slug || '')) || collections.has(col.slug)) f.problem(`collection "${col.slug}"`, 'bad or duplicate slug');
    collections.add(col.slug);
    f.texts(col.name, `collection ${col.slug}: name`, 'I13', 100);
  }

  if (!products.length) f.problem('products', 'the list is empty');
  const slugs = new Set();
  const skus = new Set();
  const usedSets = new Set();
  for (const p of f.rows(products, 'products')) {
    if (!SLUG_RE.test(String(p.slug || '')) || slugs.has(p.slug)) f.problem(`product "${p.slug}"`, 'bad or duplicate slug');
    slugs.add(p.slug);
    for (const sku of [p.sku, ...(Array.isArray(p.variants) ? p.variants.filter(isObj).map((v) => v.sku) : [])]) {
      if (!isText(sku) || !sku.startsWith(SKU_PREFIX)) f.problem(`product ${p.slug}: sku "${sku}"`, `must start with ${SKU_PREFIX}`);
      if (skus.has(sku)) f.problem(`product ${p.slug}: sku "${sku}"`, 'is used twice');
      skus.add(sku);
    }
    if (!f.decided(p.publish, `product ${p.slug}: publish`, 'I1')) continue;
    if (typeof p.publish !== 'boolean') f.problem(`product ${p.slug}: publish`, 'must be true or false');
    if (p.publish !== true) continue;
    checkProduct(p, c, collections, f);
    if (f.decided(p.field_set, `product ${p.slug}: field_set ("none" = not personalised)`, 'I7') && p.field_set !== NONE) usedSets.add(p.field_set);
  }
  if (withFields) checkFieldSets(c, usedSets, f);
  else if (usedSets.size) f.warnings.push('personalisation fields are left out (run with --with-fields)');

  const common = isObj(c.common_texts) ? c.common_texts : {};
  for (const [key, needed] of [['returns_note', usedSets.size > 0], ['product_safety', published.length > 0]]) {
    if (!needed || common[key] === NONE) continue;
    if (f.texts(common[key], `common_texts.${key}`, 'I10')) for (const l of LOCALES) checkHtml(common[key][l], `common_texts.${key}.${l}`, f);
  }
  return { ...pick(f), published, skipped: products.filter((p) => isObj(p) && p.publish === false).map((p) => p.slug) };
}

const pick = (f) => ({ problems: f.problems, undecided: f.undecided, warnings: f.warnings });

/** Prints the findings; returns true when a write must be refused. */
function reportFindings(res, log) {
  for (const w of res.warnings) log(`WARNING: ${w}`);
  if (res.problems.length) log(`Catalogue problems (${res.problems.length}):`);
  for (const p of res.problems) log(`  - ${p}`);
  if (res.undecided.length) log(`Not decided yet (${res.undecided.length}):`);
  for (const u of res.undecided) log(`  - [${u.question}] ${u.where}${u.text ? `: ${u.text}` : ''}`);
  return res.problems.length + res.undecided.length > 0;
}

/** Product description: own text, then the returns note and the safety text. */
function composeDescription(catalog, product, locale) {
  const common = isObj(catalog.common_texts) ? catalog.common_texts : {};
  const extra = [];
  if (product.field_set !== NONE && isObj(common.returns_note)) extra.push(common.returns_note[locale]);
  if (isObj(common.product_safety)) extra.push(common.product_safety[locale]);
  return [product.texts[locale].description, ...extra].join('\n');
}

module.exports = {
  STORE_SLUG,
  TEST_STORE_SLUG,
  resolveStoreSlug,
  LOCALES,
  PRIMARY_LOCALE,
  NONE,
  EMAIL_RE,
  RETURN_PLACEHOLDERS,
  isObj,
  isText,
  cents,
  parseArgs,
  detectDatabaseEnv,
  assertDatabaseEnv,
  assertApiEnv,
  readCatalog,
  readTrader,
  validateCatalog,
  reportFindings,
  composeDescription,
};
