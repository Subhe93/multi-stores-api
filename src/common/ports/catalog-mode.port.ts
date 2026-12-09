/**
 * Catalog mode of the `catalog_quote` store app (plans/namez-business/
 * PHASE6-DESIGN.md, section 5): a store with the app in effect takes no
 * orders, it collects quote requests instead.
 *
 * Call site: `OrdersService.loadOrderStore`, once, directly after the cached
 * b2b app read of the same store. The orders module imports nothing of the
 * app: `CatalogQuoteModule` (global) binds `CatalogModeService` to
 * `CATALOG_MODE_PORT` and the orders service injects it `@Optional()`, so a
 * build or a spec without the module places orders exactly as before.
 *
 * Rules for an implementation:
 *  - synchronous: no query, no await, no promise. The answer comes from the
 *    app rows the request has just loaded (StoreAppsService.peekEnabled);
 *  - `isEnabled` semantics (plan 3.7, binding): unknown app state (nothing
 *    cached, rows unreadable) never refuses. Refusing on "unknown" could not
 *    tell the catalog store from a live store, so a database hiccup would
 *    refuse the orders of live stores;
 *  - for a store without the app it does nothing at all.
 *
 * This file holds types, a symbol and the error body only.
 */

export const CATALOG_MODE_PORT = Symbol('CATALOG_MODE_PORT');
export const CATALOG_QUOTE_APP_KEY = 'catalog_quote' as const;

/** Body of the 409 a store in catalog mode answers on the order path. */
export const STORE_CATALOG_MODE = {
  code: 'STORE_CATALOG_MODE',
  message: 'This store does not take orders. Please send a quote request.',
} as const;

export interface CatalogModePort {
  /**
   * Throws 409 STORE_CATALOG_MODE when the catalog_quote app is in effect
   * according to the app rows already cached for the store. Unknown = does
   * not throw. Returns nothing and is never awaited.
   */
  assertOrderable(storeId: string): void;
}
