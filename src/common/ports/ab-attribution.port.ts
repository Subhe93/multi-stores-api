/**
 * Checkout hooks of the A/B experiments app (M181).
 *
 * Call sites: the order controllers (after an order was created), the Kustom
 * checkout (after a session was created, and when the order of a session is
 * created) and `OrdersService.markOrderPaid` (after the guarded paid flip).
 * `AbTestingModule` binds `AbAttributionService` to `AB_ATTRIBUTION_PORT`;
 * every consumer injects it `@Optional()`, so a build or a spec without the
 * module does nothing.
 *
 * Rules for an implementation: never throw, never change an order, a
 * session, a total, a tax line or a payment amount (it only reads them),
 * be idempotent (a replayed webhook counts nothing twice) and do nothing for
 * a checkout that names no experiment. Callers additionally fire the hooks
 * without awaiting them, so a slow or failing implementation can never slow
 * or break a checkout or a payment.
 */
export const AB_ATTRIBUTION_PORT = Symbol('AB_ATTRIBUTION_PORT');

export interface AbAttributionPort {
  /**
   * An order was created from a storefront checkout body. `ab` is the raw,
   * unvalidated `ab` body field (or undefined): it is cleaned here.
   */
  attributeOrder(orderId: string, ab: unknown): Promise<void>;
  /** A Kustom-first checkout session was created (no order exists yet). */
  attributeSession(sessionId: string, ab: unknown): Promise<void>;
  /** The order of a Kustom-first session was created. */
  linkSessionOrder(sessionId: string, orderId: string): Promise<void>;
  /** The order's payment was confirmed (Stripe, zero total, Kustom). */
  onOrderPaid(orderId: string): Promise<void>;
}

/**
 * Fires `hook` with the id of what `created` resolves to, without touching
 * `created` itself: the caller returns the very same promise, so the HTTP
 * answer (value or error) is exactly what it was. Nothing happens without a
 * port, without an `ab` body field or when the creation failed; an error of
 * the hook is swallowed.
 */
export function fireAbAttribution<T>(
  port: AbAttributionPort | undefined,
  created: Promise<T>,
  ab: unknown,
  hook: (port: AbAttributionPort, value: T) => Promise<void> | undefined,
): void {
  if (!port || ab === undefined || ab === null) return;
  void created
    .then((value) => hook(port, value))
    .catch(() => {
      // Never surfaced: the checkout answer does not depend on this.
    });
}
