import { BadRequestException } from '@nestjs/common';
import {
  ExternalUrlRejected,
  assertExternalHostAllowed,
  isExternalHostAllowed,
  parseExternalReturnUrl,
  tryParseExternalReturnUrl,
} from './external-site-hosts';

// ── Store checkout settings (M5 W2-A, M5-PLAN §4 M5.1) ───────────────────────
// Per-store checkout behaviour, stored in `Store.checkout_settings` (JSONB,
// nullable). NULL and every omitted key mean the platform default, which is
// exactly today's behaviour — so a store that never touched the card is
// unaffected and its storefront payload stays byte-identical (G0).
//
// The storefront mirror lives in `multi-stores-web/src/lib/checkoutSettings.ts`
// and the dashboard form in `multi-stores-dashboard/src/lib/checkoutSettings.ts`.
// Keep the three in sync when adding a key.

export const AFTER_ADD_TO_CART = ['stay', 'cart', 'checkout'] as const;
export type AfterAddToCart = (typeof AFTER_ADD_TO_CART)[number];

/** After payment: a "back to site" button, or a cancellable auto-redirect. */
export const RETURN_MODES = ['button', 'auto'] as const;
export type ReturnMode = (typeof RETURN_MODES)[number];

/**
 * Payment brand shown in the heading of the Kustom checkout ("Betala med
 * [badge]"). `klarna` is the default and is never stored; `swish` swaps the
 * logo, `none` shows the heading without a logo.
 */
export const CHECKOUT_BADGES = ['klarna', 'swish', 'none'] as const;
export type CheckoutBadge = (typeof CHECKOUT_BADGES)[number];

/**
 * Look of the focused product page. `booking` is the default and is never
 * stored; `goods` is the look for shipped products (gallery, delivery block).
 */
export const FOCUS_PRODUCT_LAYOUTS = ['booking', 'goods'] as const;
export type FocusProductLayout = (typeof FOCUS_PRODUCT_LAYOUTS)[number];

/**
 * The external-site keys (headless booking P3). A body that omits any of them
 * keeps the stored value of each omitted key (see `withStoredExternalReturn`),
 * so a client that does not know them cannot wipe them.
 */
export const EXTERNAL_RETURN_KEYS = [
  'external_site_url',
  'return_url',
  'return_mode',
  'back_label',
  'external_focus',
  'return_label',
  'focus_product_layout',
  'external_revalidate_url',
] as const;

export interface CheckoutSettings {
  /** Where the shopper goes after "add to cart". `stay` = today's toast. */
  after_add_to_cart: AfterAddToCart;
  /** Whether the checkout form requires a phone number. Today it is optional. */
  phone_required: boolean;
  /** Pay button label per locale (`{ sv: 'Betala med kort' }`); null = the
   *  storefront's translated default. */
  pay_button_label: Record<string, string> | null;
  /** Query keys that carry a coupon code on any store URL (`?coupon=CODE`). */
  coupon_param: string[];
  /** Apply a coupon found in the URL automatically. */
  coupon_autoapply: boolean;
  /** The store's own website (https, exact host). Null = no external site. */
  external_site_url: string | null;
  /** Where "back to site" goes after payment; may carry `{order_number}`
   *  and `{locale}`.
   *  Host = the external_site_url host or its www twin. Null = the site URL. */
  return_url: string | null;
  /** `button` (default) or `auto` (countdown redirect after a paid order). */
  return_mode: ReturnMode;
  /** "Back to site" button label per locale; null = translated default. */
  back_label: Record<string, string> | null;
  /** Focused storefront: the store is a purchase step of the external site
   *  (reduced header/footer, browsing pages redirect to the site). Only ever
   *  true while an external site is set; absent = off, so the internal
   *  shape of every store without it is unchanged. */
  external_focus?: boolean;
  /** Label of the "return to the website" button on the paid confirmation
   *  page, per locale. Only ever a non-empty map next to an external site;
   *  absent = the button uses `back_label` / the translated default. */
  return_label?: Record<string, string> | null;
  /** Look of the focused product page: present only as `goods`, next to an
   *  external site; absent = the booking look. */
  focus_product_layout?: Exclude<FocusProductLayout, 'booking'>;
  /** Cache endpoint of the external site (https, the site's host or its
   *  `www.` twin): the platform POSTs `{"store":"<slug>"}` to it whenever
   *  the store's data changes (RevalidationService). Owner-only: never part
   *  of the public storefront payload. Present only when set, next to an
   *  external site; absent = the site is not notified. */
  external_revalidate_url?: string;
  /** "Store without customer accounts": the automatic account email is not
   *  sent and the customer-facing "view your order" links are hidden. The
   *  customer record itself is still created. Independent of the external
   *  site; present only as `true`, absent = off. */
  no_customer_accounts?: boolean;
  /** Show the shipping cost early on the product page ("+ shipping X" /
   *  "Free shipping"). Present only as `true`, absent = off. */
  show_shipping_early?: boolean;
  /** Kustom checkout heading logo: present only as `swish` or `none`;
   *  absent = Klarna (today's heading). */
  checkout_badge?: Exclude<CheckoutBadge, 'klarna'>;
  /** One line under that heading per locale ("Betala med kort eller
   *  delbetala med Resurs Bank."); absent = no line. */
  checkout_note?: Record<string, string> | null;
  /** Terms, returns and privacy links next to the checkout's pay button.
   *  Independent of the external site; present only as `true`, absent = off. */
  checkout_legal_links?: boolean;
  /** Mandatory terms-acceptance checkbox at checkout (M190). Present only
   *  as `true`, and only next to `terms_url`, `privacy_url` and
   *  `terms_version`; absent = off. */
  terms_checkbox?: true;
  /** Purchase terms: an absolute https URL or a store-relative path. Kept
   *  while the checkbox is off, so switching it back on restores it. */
  terms_url?: string;
  /** Privacy policy: same rule as `terms_url`. */
  privacy_url?: string;
  /** Returns / refund policy (optional third link): same rule. */
  refund_url?: string;
  /** Version label of the terms; the store owner bumps it by hand. */
  terms_version?: string;
}

/** The terms-acceptance keys (M190), independent of the external site. */
export const TERMS_CHECKBOX_KEYS = [
  'terms_checkbox',
  'terms_url',
  'privacy_url',
  'refund_url',
  'terms_version',
] as const;

/** What an enabled terms checkbox is made of (`termsCheckboxOf`). */
export interface TermsCheckboxSettings {
  terms_url: string;
  privacy_url: string;
  refund_url: string | null;
  terms_version: string;
}

type ExternalReturnKey = (typeof EXTERNAL_RETURN_KEYS)[number];

/**
 * What is stored and sent to the storefront: the external-site keys appear
 * only while an external site is set, so the JSON of every other store stays
 * exactly what it was before P3. `external_focus` appears only when true, so
 * a store with a site but without the focused storefront keeps its P3 JSON.
 */
export type CompactCheckoutSettings = Omit<
  CheckoutSettings,
  ExternalReturnKey
> &
  Partial<Pick<CheckoutSettings, ExternalReturnKey>>;

/**
 * Drops the external-site keys when no external site is configured, and
 * `external_focus` whenever it is off.
 */
export function compactCheckoutSettings(
  s: CheckoutSettings,
): CompactCheckoutSettings {
  const out: CompactCheckoutSettings = { ...s };
  if (!s.external_focus) delete out.external_focus;
  if (!s.no_customer_accounts) delete out.no_customer_accounts;
  if (!s.show_shipping_early) delete out.show_shipping_early;
  if (!s.checkout_badge) delete out.checkout_badge;
  if (!s.checkout_note) delete out.checkout_note;
  if (!s.checkout_legal_links) delete out.checkout_legal_links;
  for (const k of TERMS_CHECKBOX_KEYS) if (!s[k]) delete out[k];
  if (!s.return_label) delete out.return_label;
  if (!s.focus_product_layout) delete out.focus_product_layout;
  if (!s.external_revalidate_url) delete out.external_revalidate_url;
  if (s.external_site_url) return out;
  for (const k of EXTERNAL_RETURN_KEYS) delete out[k];
  return out;
}

export const DEFAULT_CHECKOUT_SETTINGS: Readonly<CheckoutSettings> =
  Object.freeze({
    after_add_to_cart: 'stay',
    phone_required: false,
    pay_button_label: null,
    coupon_param: ['coupon'],
    coupon_autoapply: false,
    external_site_url: null,
    return_url: null,
    return_mode: 'button',
    back_label: null,
  });

// Limits for the validator. Locale keys are BCP-47-ish short tags (`sv`,
// `pt-BR`); query keys are plain URL-safe identifiers.
const MAX_LABEL_LENGTH = 60;
// The checkout heading note is one sentence, longer than a button label.
const MAX_NOTE_LENGTH = 140;
const MAX_LOCALE_LABELS = 20;
const MAX_COUPON_PARAMS = 5;
const MAX_COUPON_PARAM_LENGTH = 32;
const LOCALE_KEY_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
// Terms checkbox (M190): link targets and the version label.
const MAX_TERMS_URL_LENGTH = 500;
const MAX_TERMS_VERSION_LENGTH = 40;
// A store-relative path: one leading slash (never `//host`), URL-safe
// characters only, so it can be appended to the store base as is.
const TERMS_RELATIVE_PATH_RE = /^\/(?!\/)[A-Za-z0-9/_.~-]{1,199}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * A terms / privacy / returns link as stored: an absolute `https://` URL
 * without credentials, or a store-relative path. Null = not acceptable.
 */
export function parseTermsLink(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TERMS_URL_LENGTH) return null;
  if (CONTROL_CHARS_RE.test(trimmed) || /\s/.test(trimmed)) return null;
  if (trimmed.startsWith('/')) {
    return TERMS_RELATIVE_PATH_RE.test(trimmed) ? trimmed : null;
  }
  if (!/^https:\/\//i.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (!url.hostname) return null;
  return trimmed;
}

/** A terms version label as stored (trimmed, 1-40 characters), else null. */
export function parseTermsVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TERMS_VERSION_LENGTH) return null;
  return CONTROL_CHARS_RE.test(trimmed) ? null : trimmed;
}
const COUPON_PARAM_RE = /^[A-Za-z0-9_-]+$/;

function invalid(message: string): never {
  throw new BadRequestException({
    code: 'STORE_CHECKOUT_SETTINGS_INVALID',
    message,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates and normalizes the `checkout_settings` body of a store update.
 * Unknown keys are rejected (the dashboard only sends known ones), omitted
 * keys fall back to the default, and the result is always a full object.
 * `null` (or `{}`) clears the overrides, i.e. stores NULL.
 */
export function normalizeCheckoutSettingsInput(
  raw: unknown,
): CompactCheckoutSettings | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainObject(raw)) invalid('checkout_settings must be an object');

  const out: CheckoutSettings = { ...DEFAULT_CHECKOUT_SETTINGS };
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    switch (key) {
      case 'after_add_to_cart':
        if (value === undefined || value === null) break;
        if (!AFTER_ADD_TO_CART.includes(value as AfterAddToCart))
          invalid(
            `after_add_to_cart must be one of ${AFTER_ADD_TO_CART.join(', ')}`,
          );
        out.after_add_to_cart = value as AfterAddToCart;
        break;
      case 'phone_required':
        if (value === undefined || value === null) break;
        if (typeof value !== 'boolean')
          invalid('phone_required must be a boolean');
        out.phone_required = value;
        break;
      case 'coupon_autoapply':
        if (value === undefined || value === null) break;
        if (typeof value !== 'boolean')
          invalid('coupon_autoapply must be a boolean');
        out.coupon_autoapply = value;
        break;
      case 'external_focus':
        if (value === undefined || value === null) break;
        if (typeof value !== 'boolean')
          invalid('external_focus must be a boolean');
        if (value) out.external_focus = true;
        break;
      case 'no_customer_accounts':
        if (value === undefined || value === null) break;
        if (typeof value !== 'boolean')
          invalid('no_customer_accounts must be a boolean');
        if (value) out.no_customer_accounts = true;
        break;
      case 'show_shipping_early':
        if (value === undefined || value === null) break;
        if (typeof value !== 'boolean')
          invalid('show_shipping_early must be a boolean');
        if (value) out.show_shipping_early = true;
        break;
      case 'checkout_legal_links':
        if (value === undefined || value === null) break;
        if (typeof value !== 'boolean')
          invalid('checkout_legal_links must be a boolean');
        if (value) out.checkout_legal_links = true;
        break;
      case 'terms_checkbox':
        if (value === undefined || value === null) break;
        if (typeof value !== 'boolean')
          invalid('terms_checkbox must be a boolean');
        if (value) out.terms_checkbox = true;
        break;
      case 'terms_url':
      case 'privacy_url':
      case 'refund_url': {
        if (value === undefined || value === null || value === '') break;
        const link = parseTermsLink(value);
        if (!link)
          invalid(
            `${key} must be an https:// URL or a path starting with "/" (max ${MAX_TERMS_URL_LENGTH} characters)`,
          );
        out[key] = link;
        break;
      }
      case 'terms_version': {
        if (value === undefined || value === null || value === '') break;
        const version = parseTermsVersion(value);
        if (!version)
          invalid(
            `terms_version must be 1 to ${MAX_TERMS_VERSION_LENGTH} characters`,
          );
        out.terms_version = version;
        break;
      }
      case 'focus_product_layout':
        if (value === undefined || value === null || value === 'booking') break;
        if (value !== 'goods')
          invalid('focus_product_layout must be booking or goods');
        out.focus_product_layout = value;
        break;
      case 'checkout_badge':
        if (value === undefined || value === null || value === 'klarna') break;
        if (value !== 'swish' && value !== 'none')
          invalid('checkout_badge must be klarna, swish or none');
        out.checkout_badge = value;
        break;
      case 'checkout_note': {
        if (value === undefined || value === null) break;
        const notes = normalizeLocaleLabels(
          'checkout_note',
          value,
          MAX_NOTE_LENGTH,
        );
        if (notes) out.checkout_note = notes;
        break;
      }
      case 'return_label': {
        if (value === undefined || value === null) break;
        const labels = normalizeLocaleLabels('return_label', value);
        if (labels) out.return_label = labels;
        break;
      }
      case 'pay_button_label':
      case 'back_label':
        if (value === undefined || value === null) break;
        if (key === 'back_label')
          out.back_label = normalizeLocaleLabels('back_label', value);
        else
          out.pay_button_label = normalizeLocaleLabels(
            'pay_button_label',
            value,
          );
        break;
      case 'external_site_url':
        if (value === undefined || value === null || value === '') break;
        out.external_site_url = parseExternalReturnUrl(
          value,
          'external_site_url',
        );
        break;
      case 'return_url':
        if (value === undefined || value === null || value === '') break;
        out.return_url = parseExternalReturnUrl(value, 'return_url');
        break;
      case 'external_revalidate_url':
        if (value === undefined || value === null || value === '') break;
        out.external_revalidate_url = parseExternalReturnUrl(
          value,
          'external_revalidate_url',
        );
        break;
      case 'return_mode':
        if (value === undefined || value === null) break;
        if (!RETURN_MODES.includes(value as ReturnMode))
          invalid(`return_mode must be one of ${RETURN_MODES.join(', ')}`);
        out.return_mode = value as ReturnMode;
        break;
      case 'coupon_param': {
        if (value === undefined || value === null) break;
        if (!Array.isArray(value))
          invalid('coupon_param must be an array of query keys');
        if (value.length > MAX_COUPON_PARAMS)
          invalid(`coupon_param may hold at most ${MAX_COUPON_PARAMS} keys`);
        const keys: string[] = [];
        for (const entry of value) {
          if (typeof entry !== 'string')
            invalid('coupon_param entries must be strings');
          const trimmed = entry.trim();
          if (!trimmed) continue;
          if (
            trimmed.length > MAX_COUPON_PARAM_LENGTH ||
            !COUPON_PARAM_RE.test(trimmed)
          )
            invalid(
              `coupon_param: "${trimmed}" must be letters, digits, "_" or "-" (max ${MAX_COUPON_PARAM_LENGTH})`,
            );
          if (!keys.includes(trimmed)) keys.push(trimmed);
        }
        // An emptied list falls back to the default key rather than disabling
        // the feature silently (coupon_autoapply is the switch for that).
        out.coupon_param = keys.length
          ? keys
          : [...DEFAULT_CHECKOUT_SETTINGS.coupon_param];
        break;
      }
      default:
        invalid(`checkout_settings: unknown key "${key}"`);
    }
  }
  // Terms checkbox (M190): the switch needs its two links and a version.
  if (out.terms_checkbox) {
    for (const k of ['terms_url', 'privacy_url', 'terms_version'] as const) {
      if (!out[k]) invalid(`terms_checkbox requires ${k}`);
    }
  }
  if (out.external_site_url) {
    // The platform-host rule is NOT checked here: this function also runs
    // for bodies that only carry the stored site over, and a save of an
    // unrelated key must never start failing. `StoresService.update` checks
    // it when the site or the focused storefront actually changes.
    if (out.return_url)
      assertExternalHostAllowed(out.return_url, out.external_site_url);
    // The cache endpoint is an endpoint of that same site: the platform
    // only ever POSTs to the host the owner confirmed with the password.
    if (out.external_revalidate_url)
      assertExternalHostAllowed(
        out.external_revalidate_url,
        out.external_site_url,
        'external_revalidate_url',
      );
  } else {
    // A return target or the focused storefront without a site is refused;
    // the cosmetic keys have no meaning without a site and fall back to
    // their defaults.
    if (out.return_url)
      throw new ExternalUrlRejected('return_url', 'external_site_url_required');
    if (out.external_focus)
      throw new ExternalUrlRejected(
        'external_focus',
        'external_site_url_required',
      );
    if (out.external_revalidate_url)
      throw new ExternalUrlRejected(
        'external_revalidate_url',
        'external_site_url_required',
      );
    out.return_mode = DEFAULT_CHECKOUT_SETTINGS.return_mode;
    out.back_label = null;
    delete out.return_label;
    delete out.focus_product_layout;
  }
  return isDefaultCheckoutSettings(out) ? null : compactCheckoutSettings(out);
}

/** Validates a `{ locale: label }` map; an emptied entry means "default". */
function normalizeLocaleLabels(
  key: 'pay_button_label' | 'back_label' | 'return_label' | 'checkout_note',
  value: unknown,
  maxLength: number = MAX_LABEL_LENGTH,
): Record<string, string> | null {
  if (!isPlainObject(value))
    invalid(`${key} must be an object keyed by locale`);
  const labels: Record<string, string> = {};
  const entries = Object.entries(value);
  if (entries.length > MAX_LOCALE_LABELS)
    invalid(`${key} may hold at most ${MAX_LOCALE_LABELS} locales`);
  for (const [locale, label] of entries) {
    if (!LOCALE_KEY_RE.test(locale))
      invalid(`${key}: "${locale}" is not a locale key`);
    if (typeof label !== 'string') invalid(`${key}.${locale} must be a string`);
    const trimmed = label.trim();
    // An emptied field means "use the default for this locale".
    if (!trimmed) continue;
    if (trimmed.length > maxLength)
      invalid(`${key}.${locale} must be at most ${maxLength} characters`);
    labels[locale] = trimmed;
  }
  return Object.keys(labels).length ? labels : null;
}

/**
 * Carries the stored external-site keys a checkout_settings body (an object)
 * omits, key by key, so a client that saves only some keys (or none, an
 * older client) cannot wipe the others. An explicit empty
 * `external_site_url` (null or '') still clears every external key, and
 * `null` as the whole body still clears everything. When the body names a
 * new site, the stored return_url is carried only if it stays on that host.
 * `external_focus` follows the same rule: omitted = kept, cleared with the
 * site.
 */
export function withStoredExternalReturn(
  raw: unknown,
  stored: unknown,
): unknown {
  if (!isPlainObject(raw)) return raw;
  if (
    'external_site_url' in raw &&
    (raw.external_site_url === null ||
      raw.external_site_url === undefined ||
      raw.external_site_url === '')
  )
    return raw;
  const missing = EXTERNAL_RETURN_KEYS.filter((k) => !(k in raw));
  if (!missing.length) return raw;
  const current = readStoredCheckoutSettings(stored);
  if (!current.external_site_url) return raw;
  const carried: Record<string, unknown> = { ...raw };
  for (const k of missing) {
    if (k === 'return_url' && 'external_site_url' in raw) {
      const site = tryParseExternalReturnUrl(
        raw.external_site_url,
        'external_site_url',
      );
      if (
        !site ||
        !current.return_url ||
        !isExternalHostAllowed(current.return_url, site)
      )
        continue;
    }
    // Same rule for the cache endpoint: it follows a new site only while
    // it stays on that site's host.
    if (k === 'external_revalidate_url' && 'external_site_url' in raw) {
      const site = tryParseExternalReturnUrl(
        raw.external_site_url,
        'external_site_url',
      );
      if (
        !site ||
        !current.external_revalidate_url ||
        !isExternalHostAllowed(current.external_revalidate_url, site)
      )
        continue;
    }
    // A key the store never had is not carried as `undefined`, so the body
    // of a store without it is exactly what it was.
    if (current[k] === undefined) continue;
    carried[k] = current[k];
  }
  return carried;
}

/**
 * `withStoredExternalReturn` plus the carry-over of `no_customer_accounts`:
 * an object body that omits the key keeps the stored switch (an explicit
 * `false` / `null` turns it off, `null` as the whole body clears everything).
 * The switch is independent of the external site, so clearing the site does
 * not touch it. `checkout_legal_links` follows the same rule. Returns the
 * same reference when nothing is carried.
 */
export function withStoredCheckoutSettings(
  raw: unknown,
  stored: unknown,
): unknown {
  const carried = withStoredExternalReturn(raw, stored);
  if (!isPlainObject(carried)) return carried;
  const prev = readStoredCheckoutSettings(stored);
  let out: Record<string, unknown> = carried;
  if (!('no_customer_accounts' in carried) && prev.no_customer_accounts)
    out = { ...out, no_customer_accounts: true };
  if (!('show_shipping_early' in carried) && prev.show_shipping_early)
    out = { ...out, show_shipping_early: true };
  if (!('checkout_legal_links' in carried) && prev.checkout_legal_links)
    out = { ...out, checkout_legal_links: true };
  // Same carry-over for the checkout heading logo and note.
  if (!('checkout_badge' in carried) && prev.checkout_badge)
    out = { ...out, checkout_badge: prev.checkout_badge };
  if (!('checkout_note' in carried) && prev.checkout_note)
    out = { ...out, checkout_note: prev.checkout_note };
  // Terms checkbox (M190): each of the five keys is carried on its own, so
  // an older client cannot switch the checkbox off or wipe its links.
  for (const k of TERMS_CHECKBOX_KEYS) {
    if (!(k in carried) && prev[k]) out = { ...out, [k]: prev[k] };
  }
  return out === carried ? carried : out;
}

/**
 * Audit labels of the external-site keys an update changes: the two URLs
 * (`<key> (cleared)` when emptied) and the focused storefront switch
 * (`external_focus` when turned on, `external_focus (cleared)` when off).
 */
export function changedExternalFields(
  before: CheckoutSettings,
  after: CheckoutSettings,
): string[] {
  const fields: string[] = changedExternalUrlKeys(before, after).map((k) =>
    after[k] === null ? `${k} (cleared)` : k,
  );
  if (Boolean(before.external_focus) !== Boolean(after.external_focus))
    fields.push(
      after.external_focus ? 'external_focus' : 'external_focus (cleared)',
    );
  if (!sameLabels(before.return_label, after.return_label))
    fields.push(after.return_label ? 'return_label' : 'return_label (cleared)');
  if (
    (before.external_revalidate_url ?? null) !==
    (after.external_revalidate_url ?? null)
  )
    fields.push(
      after.external_revalidate_url
        ? 'external_revalidate_url'
        : 'external_revalidate_url (cleared)',
    );
  return fields;
}

/** Locale-by-locale comparison of two label maps, independent of key order. */
function sameLabels(
  a: Record<string, string> | null | undefined,
  b: Record<string, string> | null | undefined,
): boolean {
  const left = a ?? {};
  const right = b ?? {};
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((k) => left[k] === right[k])
  );
}

/** Names of the external-site URL keys that differ between two settings. */
export function changedExternalUrlKeys(
  before: CheckoutSettings,
  after: CheckoutSettings,
): ('external_site_url' | 'return_url')[] {
  return (['external_site_url', 'return_url'] as const).filter(
    (k) => before[k] !== after[k],
  );
}

/** True when every key equals the platform default. */
export function isDefaultCheckoutSettings(s: CheckoutSettings): boolean {
  const d = DEFAULT_CHECKOUT_SETTINGS;
  return (
    s.after_add_to_cart === d.after_add_to_cart &&
    s.phone_required === d.phone_required &&
    s.coupon_autoapply === d.coupon_autoapply &&
    s.pay_button_label === null &&
    s.external_site_url === null &&
    s.return_url === null &&
    s.return_mode === d.return_mode &&
    s.back_label === null &&
    !s.external_focus &&
    !s.no_customer_accounts &&
    !s.show_shipping_early &&
    !s.checkout_badge &&
    !s.checkout_note &&
    !s.checkout_legal_links &&
    TERMS_CHECKBOX_KEYS.every((k) => !s[k]) &&
    !s.focus_product_layout &&
    !s.external_revalidate_url &&
    s.coupon_param.length === d.coupon_param.length &&
    s.coupon_param.every((k, i) => k === d.coupon_param[i])
  );
}

/**
 * Reads a stored `Store.checkout_settings` value defensively (a hand-edited
 * row must not break the storefront): unknown/invalid keys are ignored and
 * the result is a full object with defaults filled in.
 */
export function readStoredCheckoutSettings(raw: unknown): CheckoutSettings {
  const out: CheckoutSettings = { ...DEFAULT_CHECKOUT_SETTINGS };
  if (!isPlainObject(raw)) return out;
  if (AFTER_ADD_TO_CART.includes(raw.after_add_to_cart as AfterAddToCart))
    out.after_add_to_cart = raw.after_add_to_cart as AfterAddToCart;
  if (typeof raw.phone_required === 'boolean')
    out.phone_required = raw.phone_required;
  if (typeof raw.coupon_autoapply === 'boolean')
    out.coupon_autoapply = raw.coupon_autoapply;
  out.pay_button_label = readStoredLabels(raw.pay_button_label);
  // External site (P3): re-checked on every read, so a hand-edited row can
  // never turn the storefront into an open redirect.
  const site = tryParseExternalReturnUrl(
    raw.external_site_url,
    'external_site_url',
  );
  if (site) {
    out.external_site_url = site;
    const ret = tryParseExternalReturnUrl(raw.return_url, 'return_url');
    if (ret && isExternalHostAllowed(ret, site)) out.return_url = ret;
    if (RETURN_MODES.includes(raw.return_mode as ReturnMode))
      out.return_mode = raw.return_mode as ReturnMode;
    out.back_label = readStoredLabels(raw.back_label);
    if (raw.external_focus === true) out.external_focus = true;
    const returnLabel = readStoredLabels(raw.return_label);
    if (returnLabel) out.return_label = returnLabel;
    if (raw.focus_product_layout === 'goods')
      out.focus_product_layout = 'goods';
    const revalidate = tryParseExternalReturnUrl(
      raw.external_revalidate_url,
      'external_revalidate_url',
    );
    if (revalidate && isExternalHostAllowed(revalidate, site))
      out.external_revalidate_url = revalidate;
  }
  if (raw.no_customer_accounts === true) out.no_customer_accounts = true;
  if (raw.show_shipping_early === true) out.show_shipping_early = true;
  if (raw.checkout_legal_links === true) out.checkout_legal_links = true;
  if (raw.checkout_badge === 'swish' || raw.checkout_badge === 'none')
    out.checkout_badge = raw.checkout_badge;
  const note = readStoredLabels(raw.checkout_note);
  if (note) out.checkout_note = note;
  // Terms checkbox (M190): each value is re-checked; the switch is on only
  // when both links and the version are usable, so the API and the
  // storefront always agree on whether acceptance is required.
  const termsUrl = parseTermsLink(raw.terms_url);
  if (termsUrl) out.terms_url = termsUrl;
  const privacyUrl = parseTermsLink(raw.privacy_url);
  if (privacyUrl) out.privacy_url = privacyUrl;
  const refundUrl = parseTermsLink(raw.refund_url);
  if (refundUrl) out.refund_url = refundUrl;
  const termsVersion = parseTermsVersion(raw.terms_version);
  if (termsVersion) out.terms_version = termsVersion;
  if (raw.terms_checkbox === true && termsUrl && privacyUrl && termsVersion)
    out.terms_checkbox = true;
  if (Array.isArray(raw.coupon_param)) {
    const keys = raw.coupon_param.filter(
      (k): k is string => typeof k === 'string' && COUPON_PARAM_RE.test(k),
    );
    if (keys.length) out.coupon_param = keys;
  }
  return out;
}

function readStoredLabels(raw: unknown): Record<string, string> | null {
  if (!isPlainObject(raw)) return null;
  const labels: Record<string, string> = {};
  for (const [locale, label] of Object.entries(raw)) {
    if (typeof label === 'string' && label.trim())
      labels[locale] = label.trim();
  }
  return Object.keys(labels).length ? labels : null;
}

/**
 * The public projection for `GET /storefront/:slug`: the full settings when
 * the store overrides anything, `undefined` when everything is default so the
 * `checkout` key is absent and existing payloads stay byte-identical.
 */
export function publicCheckoutSettings(
  raw: unknown,
): CompactCheckoutSettings | undefined {
  if (raw === null || raw === undefined) return undefined;
  const settings = readStoredCheckoutSettings(raw);
  // Terms checkbox (M190): its links and version are public only while the
  // checkbox is on; a store that merely keeps them stored shows nothing.
  if (!settings.terms_checkbox) {
    for (const k of TERMS_CHECKBOX_KEYS) delete settings[k];
  }
  // The cache endpoint of the external site is owner-only: the storefront
  // has no use for it and it never travels in a public payload.
  delete settings.external_revalidate_url;
  return isDefaultCheckoutSettings(settings)
    ? undefined
    : compactCheckoutSettings(settings);
}

/**
 * The enabled terms checkbox of a stored `Store.checkout_settings` value
 * (M190), or null when the store does not require acceptance. Read with the
 * same defensive rules as the storefront payload.
 */
export function termsCheckboxOf(raw: unknown): TermsCheckboxSettings | null {
  const s = readStoredCheckoutSettings(raw);
  if (!s.terms_checkbox || !s.terms_url || !s.privacy_url || !s.terms_version)
    return null;
  return {
    terms_url: s.terms_url,
    privacy_url: s.privacy_url,
    refund_url: s.refund_url ?? null,
    terms_version: s.terms_version,
  };
}
