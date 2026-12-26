// Mirror of multi-stores-shared/src/constants/store-apps.ts — keep in sync.

// Registry of the per-store apps (feature add-ons). A store with no StoreApp
// rows behaves exactly as a store without the apps system; every app is a
// strict opt-in that an admin makes available and the creator then enables.
// Source of truth for the mirrors in api / dashboard / web — keep in sync.

export const STORE_APP_KEYS = [
  'markets',
  'b2b',
  'invoices',
  'importer',
  'personalization',
  'production',
  'designer',
  'feeds',
  'zoho_mail',
  'product_layout',
  'reviews',
  'product_content',
  'ab_testing',
  'supplier_sync',
  'catalog_quote',
  'blog',
  'smart_search',
] as const;

export type StoreAppKey = (typeof STORE_APP_KEYS)[number];

export interface StoreAppDefinition {
  key: StoreAppKey;
  // i18n keys resolved by each app (dashboard: creator.apps.<key>.name).
  name_key: string;
  description_key: string;
  // Only an INDEPENDENT store may enable it.
  requires_independent: boolean;
  // Apps that must be enabled first; disabling one of them while this app is
  // enabled is refused.
  depends_on: StoreAppKey[];
  // When true the app's settings object is included in the public storefront
  // payload (GET /storefront/:slug → apps[key].settings). Off for every app
  // until an app actually needs it.
  expose_settings_to_storefront: boolean;
  // When set (and settings are exposed), only these keys of the settings
  // object reach the public payload; every other key stays private.
  public_settings_keys?: string[];
}

export const STORE_APPS: Record<StoreAppKey, StoreAppDefinition> = {
  markets: {
    key: 'markets',
    name_key: 'markets.name',
    description_key: 'markets.description',
    requires_independent: true,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  b2b: {
    key: 'b2b',
    name_key: 'b2b.name',
    description_key: 'b2b.description',
    requires_independent: false,
    depends_on: [],
    // The storefront reads allow_company / default_buyer_type from the
    // public payload (apps.b2b.settings) to seed the buyer-type toggle, and
    // the reverse-charge switch / pricing to show the VAT-number check.
    // vies_requester_vat stays private.
    expose_settings_to_storefront: true,
    public_settings_keys: [
      'allow_company',
      'default_buyer_type',
      'require_vat_number',
      'org_number_countries',
      'reverse_charge_enabled',
      'reverse_charge_pricing',
    ],
  },
  invoices: {
    key: 'invoices',
    name_key: 'invoices.name',
    description_key: 'invoices.description',
    requires_independent: true,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  importer: {
    key: 'importer',
    name_key: 'importer.name',
    description_key: 'importer.description',
    requires_independent: true,
    depends_on: ['markets'],
    expose_settings_to_storefront: false,
  },
  // M4.1: advanced product personalization (repeaters, conditions, presets,
  // variation cards). Applies only to the creator's own products.
  personalization: {
    key: 'personalization',
    name_key: 'personalization.name',
    description_key: 'personalization.description',
    requires_independent: false,
    depends_on: [],
    // retention_days and free_shipping_country stay private.
    expose_settings_to_storefront: true,
    public_settings_keys: [
      'free_shipping_badge',
      'card_price_mode',
      'validation_summary',
      'url_prefill',
      'listing_cta',
    ],
  },
  // M4.3: per-order production checklist (post-order only).
  production: {
    key: 'production',
    name_key: 'production.name',
    description_key: 'production.description',
    requires_independent: false,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  // M4.2: product designer (templates in mm, storefront canvas editor,
  // server-rendered print files). Independent-only: the creator is the sole
  // fulfiller of designed lines.
  designer: {
    key: 'designer',
    name_key: 'designer.name',
    description_key: 'designer.description',
    requires_independent: true,
    depends_on: [],
    // Retention and print settings stay private.
    expose_settings_to_storefront: true,
    public_settings_keys: [
      'max_upload_mb',
      'min_effective_dpi_warning',
      'shop_button_text',
    ],
  },
  // M5.6: Google Merchant / Meta catalog product feeds (public token URLs).
  // Any store type; settings (token!) never reach the storefront payload.
  feeds: {
    key: 'feeds',
    name_key: 'feeds.name',
    description_key: 'feeds.description',
    requires_independent: false,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  // Transactional email through the store's own Zoho Mail mailbox (OAuth).
  // Independent-only: marketplace stores always use the platform sender.
  zoho_mail: {
    key: 'zoho_mail',
    name_key: 'zoho_mail.name',
    description_key: 'zoho_mail.description',
    requires_independent: true,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  // Beta (plans/product-template-layout): build the product template from
  // separate product blocks inside Row / Column / Grid containers. Off by
  // default; the admin makes it available per store, then the owner enables
  // it. Switching it off only stops new containers / product blocks in the
  // builder; pages already saved with them keep rendering.
  product_layout: {
    key: 'product_layout',
    name_key: 'product_layout.name',
    description_key: 'product_layout.description',
    requires_independent: false,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  // M171: verified-buyer product reviews (moderated in the dashboard, shown on
  // the product page, aggregateRating in the product JSON-LD). Any store
  // type. Settings (server-side only, never in the storefront payload):
  // auto_publish, request_email, request_delay_days, notify_owner (M183:
  // review-request email to the buyer and new-review email to the owner).
  reviews: {
    key: 'reviews',
    name_key: 'reviews.name',
    description_key: 'reviews.description',
    requires_independent: false,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  // M180: per-product page content built in the page builder (one
  // PRODUCT_CONTENT page per product, rendered at the slot of the product
  // template). Any store type, no settings. Off and unavailable by default:
  // the admin makes it available per store, then the owner enables it.
  // Switching it off hides published content on the storefront (unlike
  // product_layout); the content itself is kept.
  product_content: {
    key: 'product_content',
    name_key: 'product_content.name',
    description_key: 'product_content.description',
    requires_independent: false,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  // M181: A/B experiments on product pages (variant B = the same page plus
  // experiment CSS / JS written by a platform admin). Any store type. Off
  // and unavailable by default: the admin makes it available per store, then
  // the owner enables it. The only setting (require_consent) is written by
  // the admin and travels inside the experiment payload, never in the
  // storefront apps payload. Withdrawing availability stops every
  // experiment of the store on the storefront at once.
  ab_testing: {
    key: 'ab_testing',
    name_key: 'ab_testing.name',
    description_key: 'ab_testing.description',
    requires_independent: false,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  // Namez Business (plans/namez-business): supplier catalog sync. In this
  // version only the listing index of a synced catalog: filter, facet counts
  // and sorting of the storefront product list answered from index tables,
  // the trimmed product card and a cap on the unpaged list. Independent-only.
  // Off and unavailable by default: the admin makes it available per store.
  // The only setting (listing_unpaged_cap) is written by the admin and never
  // reaches the storefront payload.
  // Phase 1 (plans/namez-business/PHASE1-DESIGN.md): the app also holds the
  // supplier connection (encrypted write-only login) and the dry run, in its
  // own tables and routes (modules/supplier-sync); nothing of it is a setting.
  supplier_sync: {
    key: 'supplier_sync',
    name_key: 'supplier_sync.name',
    description_key: 'supplier_sync.description',
    requires_independent: true,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  // Namez Business phase 6 (plans/namez-business/PHASE6-DESIGN.md): catalog
  // mode and quote requests. A store with this app in effect takes no orders
  // (one server refusal on the order path) and collects quote requests
  // instead: request basket, form, two mails, list in the dashboard.
  // Independent-only. Off and unavailable by default: the admin makes it
  // available per store, then the owner enables it. Only the listed keys
  // reach the storefront payload; number prefix and mail texts stay private.
  catalog_quote: {
    key: 'catalog_quote',
    name_key: 'catalog_quote.name',
    description_key: 'catalog_quote.description',
    requires_independent: true,
    depends_on: [],
    expose_settings_to_storefront: true,
    public_settings_keys: [
      'mode',
      'price_visibility',
      'org_number_required',
      'form',
      'privacy_path',
      'tiers',
      'tier_scope',
      'from_basis',
      'stock_display',
      'stock_note',
    ],
  },
  // M184: store blog: posts per locale, categories, tags, related products, latest
  // posts section. Any store type. Off and unavailable by default. Settings stay
  // server-side; the public blog routes return what the pages need.
  blog: {
    key: 'blog',
    name_key: 'blog.name',
    description_key: 'blog.description',
    requires_independent: false,
    depends_on: [],
    expose_settings_to_storefront: false,
  },
  // Smart search (plans/smart-search/PLAN.md, stage 1): the storefront product
  // search answered from a per-store search index (title, descriptions,
  // collections, tags, variant values, brand, codes) with accent folding,
  // typo tolerance and relevance order. Any store type. Off and unavailable
  // by default: the admin makes it available per store, then the owner
  // enables it; a store without it keeps the title-contains search unchanged.
  // Only the listed keys reach the storefront payload.
  smart_search: {
    key: 'smart_search',
    name_key: 'smart_search.name',
    description_key: 'smart_search.description',
    requires_independent: false,
    depends_on: [],
    expose_settings_to_storefront: true,
    public_settings_keys: ['suggest', 'min_chars'],
  },
};

export function isStoreAppKey(value: unknown): value is StoreAppKey {
  return (
    typeof value === 'string' &&
    (STORE_APP_KEYS as readonly string[]).includes(value)
  );
}

/** Apps that list `key` in their depends_on. */
export function storeAppDependents(key: StoreAppKey): StoreAppKey[] {
  return STORE_APP_KEYS.filter((k) => STORE_APPS[k].depends_on.includes(key));
}
