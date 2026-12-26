import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  SEARCH_DIRTY_PORT,
  type SearchDirtyPort,
} from '../ports/product-search.port';
import {
  EXTERNAL_REVALIDATE_DEPS,
  EXTERNAL_REVALIDATE_KEY,
  ExternalRevalidateError,
  parseExternalRevalidateTarget,
  postExternalRevalidate,
  type ExternalRevalidateDeps,
} from './external-revalidate';

/** Trailing debounce of calls for one slug / tag (a bulk action = one POST). */
const DEBOUNCE_MS = 300;
/** A steady stream of calls still sends at least this often. */
const DEBOUNCE_MAX_WAIT_MS = 2000;
/**
 * Wait before each attempt: at once, then after 1 s, 5 s and 30 s. The last
 * step outlasts a storefront restart (a deploy answers 502 for longer than
 * the first three attempts take).
 */
const ATTEMPT_DELAYS_MS = [0, 1000, 5000, 30_000];
/** Attempts of a send the caller waits for (manual flush). */
const WAITED_ATTEMPTS = 2;
/** One attempt may not hang longer than this. */
const REQUEST_TIMEOUT_MS = 10_000;
/** POSTs in flight at the same time (many reselling stores of one product). */
const MAX_CONCURRENT = 10;
/** Longest a flush (shutdown, script exit) waits for deliveries in flight. */
const FLUSH_WAIT_MS = 5000;

// ── External site (a store's own website, `external_revalidate_url`) ────────
/** Wait before each attempt of the POST to a store's own website. */
const EXTERNAL_ATTEMPT_DELAYS_MS = [0, 1000, 5000];
/** One attempt (DNS, connect, answer headers) may not take longer. */
const EXTERNAL_REQUEST_TIMEOUT_MS = 8000;
/**
 * How long the list of stores that name an endpoint is kept. One read of the
 * whole (short) list per window, however many writes happen: a store without
 * the setting never costs a query of its own. The process that saves the
 * setting forgets its copy at once; another process (a second API instance,
 * the supplier runner) follows within this window. That gap is accepted: a
 * write of such a process right after the endpoint was first saved is not
 * announced to the site, and the next write is.
 */
const EXTERNAL_TARGETS_TTL_MS = 15_000;
/**
 * A failed read of that list is tried again this soon (not once per write:
 * no retry storm). Until then the last good list keeps being used.
 */
const EXTERNAL_TARGETS_RETRY_MS = 3000;
/**
 * Shortest pause between two POSTs to one store's website, whichever path
 * asked for them (debounced write, manual flush, queue). Everything asked
 * for meanwhile becomes one POST. The host is owner-supplied, so this is
 * also the cap of what one store can make the platform send to it.
 */
const EXTERNAL_MIN_INTERVAL_MS = 1000;
/** Longest failure text kept in a log line. */
const EXTERNAL_LOG_REASON_MAX = 200;

interface PendingSend {
  key: string;
  body: Record<string, string>;
  label: string;
  firstAt: number;
  timer?: ReturnType<typeof setTimeout>;
  /** The store's search index was marked dirty for this window already. */
  searchMarked?: boolean;
}

/**
 * What a revalidation call says about the change behind it.
 *
 * `search: true` = the change can alter what a product search finds: a
 * product, variant or translation was created, edited, published,
 * unpublished or deleted, or a collection / tag changed. Only then is a
 * rebuild of the store's search index queued (smart_search app; a no-op
 * for a store without it). The default is false: most revalidations (stock
 * after an order, reviews, theme, menus, pages, blog, payments) leave the
 * search documents as they are, and a full rebuild per such write would be
 * wasted work. A writer that forgets the flag is caught by the nightly
 * reconcile of the search index worker.
 */
export interface RevalidateOptions {
  search?: boolean;
}

/** `{ search: true }`, for the product-related callers. */
export const SEARCH_CHANGED: RevalidateOptions = Object.freeze({
  search: true,
});

/**
 * Tells the storefront (Next.js) to drop its cached data for a store after a
 * mutation, so creators see published changes within seconds. Fire-and-forget:
 * the public methods only schedule the request and return, and a failed
 * revalidation must never break the originating mutation. Delivery is
 * debounced per slug, retried a few times and, when it still fails, logged
 * once (the time-based revalidate fallback on the web side then catches up
 * for changed data; a deleted resource stays cached until the next call).
 */
@Injectable()
export class RevalidationService implements OnModuleDestroy {
  private readonly logger = new Logger(RevalidationService.name);
  private readonly pending = new Map<string, PendingSend>();
  private readonly queue: PendingSend[] = [];
  /** Keys waiting in `queue`: one slug is queued once. */
  private readonly queued = new Set<string>();
  /** Deliveries that were started and have not settled yet. */
  private readonly inFlight = new Set<Promise<void>>();
  private active = 0;
  /** Set at shutdown: nothing is debounced any more. */
  private closing = false;
  /** slug -> endpoint of the stores that notify their own website. */
  private externalTargets?: {
    at: number;
    /** How long this entry is used (shorter after a failed read). */
    ttl: number;
    load: Promise<Map<string, string>>;
    /** Set once `load` settled: lets the common case answer synchronously. */
    map?: Map<string, string>;
  };
  /**
   * Stores with a POST to their own website in flight. The value turns true
   * when another send was asked for meanwhile: it is sent once, afterwards.
   */
  private readonly externalBusy = new Map<string, boolean>();
  /** slug -> when the last POST to the store's own website ended. */
  private readonly externalLastSent = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    // smart_search app: the store's search index follows the product
    // writes among the calls that drop its storefront cache (those made
    // with `search: true`). Optional and trailing: absent (a script, a
    // spec, a process without the app's module) = nothing more happens here.
    @Optional()
    @Inject(SEARCH_DIRTY_PORT)
    private readonly searchDirty?: SearchDirtyPort,
    // Test seam of the POST to a store's own website (DNS lookup and
    // transport). Never provided in production: the real resolver and a
    // connection pinned to the vetted address are used.
    @Optional()
    @Inject(EXTERNAL_REVALIDATE_DEPS)
    private readonly externalDeps?: ExternalRevalidateDeps,
  ) {}

  /** Resolve a store id to its slug, then revalidate. No-op if not found. */
  async revalidateStoreById(
    storeId: string,
    options?: RevalidateOptions,
  ): Promise<void> {
    try {
      const store = await this.prisma.store.findUnique({
        where: { id: storeId },
        select: { slug: true },
      });
      if (store?.slug) {
        await this.revalidateStoreBySlug(store.slug, ...rest(options));
      }
    } catch (err) {
      // The mutation is already committed: never turn it into an error.
      this.logger.warn(
        `Revalidation lookup for store id "${storeId}" failed: ${reason(err)}`,
      );
    }
  }

  /** Resolve a creator's (1:1) store slug, then revalidate. No-op if none. */
  async revalidateStoreByCreatorId(
    creatorId: string,
    options?: RevalidateOptions,
  ): Promise<void> {
    try {
      const store = await this.prisma.store.findUnique({
        where: { creator_id: creatorId },
        select: { slug: true },
      });
      if (store?.slug) {
        await this.revalidateStoreBySlug(store.slug, ...rest(options));
      }
    } catch (err) {
      this.logger.warn(
        `Revalidation lookup for creator id "${creatorId}" failed: ${reason(err)}`,
      );
    }
  }

  /**
   * Slugs of every store that sells a provider product (its CustomProduct
   * rows). Read this BEFORE a delete, when the rows still exist. A failed
   * lookup is logged and answers no slugs.
   */
  async storeSlugsByBaseProductId(productId: string): Promise<string[]> {
    try {
      const rows = await this.prisma.customProduct.findMany({
        where: { product_id: productId },
        select: { creator_id: true },
        distinct: ['creator_id'],
      });
      if (!rows.length) return [];
      const stores = await this.prisma.store.findMany({
        where: { creator_id: { in: rows.map((r) => r.creator_id) } },
        select: { slug: true },
      });
      return stores.map((s) => s.slug).filter((s): s is string => !!s);
    } catch (err) {
      this.logger.warn(
        `Revalidation lookup for base product "${productId}" failed: ${reason(err)}`,
      );
      return [];
    }
  }

  /**
   * A provider changed a base product (images, videos, texts): refresh every
   * reselling store, so a removed video does not stay on them for the
   * time-based fallback window.
   */
  async revalidateStoresByBaseProductId(
    productId: string,
    options?: RevalidateOptions,
  ): Promise<void> {
    await this.revalidateStoreSlugs(
      await this.storeSlugsByBaseProductId(productId),
      ...rest(options),
    );
  }

  /**
   * Refresh the stores that show a product: the creator's own store, or, for
   * a provider product, every store reselling it (CustomProduct base).
   */
  async revalidateStoresOfProduct(
    product: {
      id: string;
      creator_id: string | null;
      provider_id: string | null;
    },
    options?: RevalidateOptions,
  ): Promise<void> {
    if (product.creator_id) {
      await this.revalidateStoreByCreatorId(
        product.creator_id,
        ...rest(options),
      );
    } else if (product.provider_id) {
      await this.revalidateStoresByBaseProductId(product.id, ...rest(options));
    }
  }

  /** Revalidate several stores (sent a few requests at a time). */
  async revalidateStoreSlugs(
    slugs: string[],
    options?: RevalidateOptions,
  ): Promise<void> {
    const unique = [...new Set(slugs)];
    for (let i = 0; i < unique.length; i += 10) {
      await Promise.all(
        unique
          .slice(i, i + 10)
          .map((slug) => this.revalidateStoreBySlug(slug, ...rest(options))),
      );
    }
  }

  /**
   * POST the store slug to the storefront's /api/revalidate endpoint. Only
   * schedules the request: calls for one slug within a short window are
   * sent as one POST, in the background.
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  async revalidateStoreBySlug(
    slug: string,
    options?: RevalidateOptions,
  ): Promise<void> {
    const key = `slug:${slug}`;
    this.schedule(key, { slug }, `store "${slug}"`);
    if (options?.search !== true) return;
    // One mark per debounce window: a send for this slug that is already
    // waiting and was marked covers this call too.
    const entry = this.pending.get(key);
    if (entry?.searchMarked) return;
    if (entry) entry.searchMarked = true;
    this.markSearchDirty(slug);
  }

  /**
   * Queue a rebuild of the store's search index (smart_search app; a no-op
   * for a store without it). Only for a change that can alter the search
   * documents (RevalidateOptions.search). Not awaited and never an error of
   * the caller: the mutation is already committed.
   */
  private markSearchDirty(slug: string): void {
    if (!this.searchDirty) return;
    try {
      void this.searchDirty.markStoreSlugDirty(slug).catch(() => undefined);
    } catch {
      // The port promises not to throw; a broken one must not break a write.
    }
  }

  /**
   * Purge a platform-wide storefront cache tag (e.g. `legal` after an admin
   * edits a legal page). The storefront only accepts an allow-listed set.
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  async revalidateTag(tag: string): Promise<void> {
    this.schedule(`tag:${tag}`, { tag }, `tag "${tag}"`);
  }

  /**
   * Revalidate one store now and wait for the outcome (the manual "flush
   * cache" action answers after the POST). No debounce; a send for the same
   * slug that was still waiting is replaced by this one. Never rejects.
   */
  async revalidateStoreBySlugNow(
    slug: string,
    options?: RevalidateOptions,
  ): Promise<void> {
    const key = `slug:${slug}`;
    if (options?.search === true) this.markSearchDirty(slug);
    const waiting = this.pending.get(key);
    if (waiting) {
      clearTimeout(waiting.timer);
      this.pending.delete(key);
    }
    await this.start({ slug }, `store "${slug}"`, WAITED_ATTEMPTS);
  }

  /**
   * Send everything that is still waiting (debounce window and queue) now,
   * one attempt each, and wait for all deliveries in flight, at most
   * `maxWaitMs`. For a caller that is about to exit: the shutdown hook, or a
   * script that uses this service outside Nest (the debounce timer is
   * unref'd and would never fire there).
   */
  async flush(maxWaitMs = FLUSH_WAIT_MS): Promise<void> {
    const waiting = [...this.pending.values(), ...this.queue.splice(0)];
    this.pending.clear();
    this.queued.clear();
    for (const entry of waiting) {
      clearTimeout(entry.timer);
      void this.start(entry.body, entry.label, 1);
    }
    if (!this.inFlight.size) return;
    let cap: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([...this.inFlight]),
      new Promise<void>((resolve) => {
        cap = setTimeout(resolve, maxWaitMs);
      }),
    ]);
    clearTimeout(cap);
  }

  /**
   * Shutdown: send what is waiting and give the deliveries in flight a few
   * seconds. A mutation that finishes after this point is sent at once.
   */
  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    await this.flush();
  }

  /** Trailing debounce per key; never throws into the caller. */
  private schedule(
    key: string,
    body: Record<string, string>,
    label: string,
  ): void {
    try {
      if (this.closing) {
        // No timer would fire any more: send now, once.
        void this.start(body, label, 1);
        return;
      }
      const now = Date.now();
      let entry = this.pending.get(key);
      if (entry) clearTimeout(entry.timer);
      else {
        entry = { key, body, label, firstAt: now };
        this.pending.set(key, entry);
      }
      const wait = Math.max(
        0,
        Math.min(DEBOUNCE_MS, entry.firstAt + DEBOUNCE_MAX_WAIT_MS - now),
      );
      entry.timer = setTimeout(() => this.enqueue(key), wait);
      // A waiting revalidation must not keep the process alive.
      entry.timer.unref?.();
    } catch (err) {
      this.logger.warn(`Revalidation for ${label} not sent: ${reason(err)}`);
    }
  }

  /** The debounce window of `key` ended: hand it to the sender. */
  private enqueue(key: string): void {
    const entry = this.pending.get(key);
    if (!entry) return;
    this.pending.delete(key);
    // Already waiting for a slot: that send covers this call too.
    if (!this.queued.has(key)) {
      this.queued.add(key);
      this.queue.push(entry);
    }
    this.drain();
  }

  private drain(): void {
    while (this.active < MAX_CONCURRENT && this.queue.length) {
      const job = this.queue.shift() as PendingSend;
      this.queued.delete(job.key);
      this.active++;
      void this.start(job.body, job.label).then(() => {
        this.active--;
        this.drain();
      });
    }
  }

  /**
   * Start one delivery and track it until it settles. Never rejects. The
   * one send point of every store invalidation, so the store's own website
   * (when it names an endpoint) is told here too, on its own track: the
   * returned promise does not wait for it.
   */
  private start(
    body: Record<string, string>,
    label: string,
    maxAttempts?: number,
  ): Promise<void> {
    if (body.slug) this.notifyExternalSite(body.slug, maxAttempts);
    const run = this.deliver(body, label, maxAttempts)
      .catch((err) => {
        this.logger.warn(`Revalidation for ${label} not sent: ${reason(err)}`);
      })
      .finally(() => {
        this.inFlight.delete(run);
      });
    this.inFlight.add(run);
    return run;
  }

  /**
   * POST with retries. Network errors, timeouts and 408 / 429 / 5xx answers
   * are retried; another 4xx (e.g. a wrong secret) is final at once. One
   * warning per final failure; never rejects.
   */
  private async deliver(
    body: Record<string, string>,
    label: string,
    maxAttempts = ATTEMPT_DELAYS_MS.length,
  ): Promise<void> {
    const baseUrl = process.env.STOREFRONT_URL;
    const secret = process.env.REVALIDATE_SECRET;

    if (!baseUrl || !secret) {
      this.logger.warn(
        'STOREFRONT_URL or REVALIDATE_SECRET not set — skipping revalidation',
      );
      return;
    }

    let failure = '';
    let attempts = 0;
    for (; attempts < maxAttempts; ) {
      const delay = ATTEMPT_DELAYS_MS[attempts];
      if (delay > 0) await sleep(delay);
      attempts++;
      try {
        const res = await fetch(`${baseUrl}/api/revalidate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-revalidate-secret': secret,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        // Release the connection: the answer's body is never read.
        await res.body?.cancel().catch(() => undefined);
        if (res.ok) return;
        failure = `returned ${res.status} ${res.statusText}`;
        if (!isRetryableStatus(res.status)) break;
      } catch (err) {
        failure = `request failed: ${reason(err)}`;
      }
    }
    this.logger.warn(
      `Revalidation for ${label} failed after ${attempts} attempt(s): ${failure}`,
    );
  }

  // ── External site (a store's own website) ─────────────────────────────────

  /**
   * Forget the cached list of external endpoints. Called by the store
   * settings after a save, so the new (or cleared) endpoint is used by the
   * very next send of this process.
   */
  forgetExternalRevalidateTargets(): void {
    this.externalTargets = undefined;
    // Housekeeping: a pause that is over is of no use (a renamed slug would
    // otherwise stay here for the life of the process).
    const now = Date.now();
    for (const [slug, at] of this.externalLastSent)
      if (now - at >= EXTERNAL_MIN_INTERVAL_MS)
        this.externalLastSent.delete(slug);
  }

  /**
   * Tell the store's own website to drop its cache, if the store names an
   * endpoint. Fire-and-forget and tracked like the storefront deliveries (a
   * flush gives it the same bounded wait). Never throws.
   */
  private notifyExternalSite(slug: string, maxAttempts?: number): void {
    try {
      // The common case: the list is fresh and the store is not on it.
      const cached = this.externalTargets;
      if (
        cached?.map &&
        Date.now() - cached.at < cached.ttl &&
        !cached.map.has(slug)
      )
        return;
      const run = this.runExternal(slug, maxAttempts)
        .catch((err) => {
          this.logger.warn(
            `External site revalidation for store "${slug}" not sent: ${bounded(reason(err))}`,
          );
        })
        .finally(() => {
          this.inFlight.delete(run);
        });
      this.inFlight.add(run);
    } catch (err) {
      this.logger.warn(
        `External site revalidation for store "${slug}" not sent: ${bounded(reason(err))}`,
      );
    }
  }

  /**
   * One store's sends, one at a time and at least EXTERNAL_MIN_INTERVAL_MS
   * apart: sends asked for during a send or during the pause become one.
   */
  private async runExternal(slug: string, maxAttempts?: number): Promise<void> {
    if (!(await this.loadExternalTargets()).has(slug)) return;
    if (this.externalBusy.has(slug)) {
      this.externalBusy.set(slug, true);
      return;
    }
    this.externalBusy.set(slug, false);
    try {
      for (;;) {
        // Not at shutdown: the process is about to exit and this is its
        // last word to the site.
        const last = this.externalLastSent.get(slug);
        if (last !== undefined && !this.closing) {
          const wait = last + EXTERNAL_MIN_INTERVAL_MS - Date.now();
          if (wait > 0) await sleep(wait);
        }
        this.externalBusy.set(slug, false);
        // Read again: the endpoint may have been changed or cleared.
        const target = (await this.loadExternalTargets()).get(slug);
        if (!target) return;
        await this.deliverExternal(
          slug,
          target,
          this.closing ? 1 : maxAttempts,
        );
        this.externalLastSent.set(slug, Date.now());
        if (!this.externalBusy.get(slug)) return;
      }
    } finally {
      this.externalBusy.delete(slug);
    }
  }

  /**
   * slug -> endpoint of every store that names one. A failed read is logged
   * and not kept as "no store": the last good list (when there is one) is
   * used meanwhile and the read is tried again after a short pause.
   */
  private loadExternalTargets(): Promise<Map<string, string>> {
    const cached = this.externalTargets;
    if (cached && Date.now() - cached.at < cached.ttl) return cached.load;
    const entry: NonNullable<RevalidationService['externalTargets']> = {
      at: Date.now(),
      ttl: EXTERNAL_TARGETS_TTL_MS,
      load: this.readExternalTargets().then((read) => {
        if (!read) entry.ttl = EXTERNAL_TARGETS_RETRY_MS;
        const map = read ?? cached?.map ?? new Map<string, string>();
        entry.map = map;
        return map;
      }),
    };
    this.externalTargets = entry;
    return entry.load;
  }

  /** The list from the database; null when the read failed (logged). */
  private async readExternalTargets(): Promise<Map<string, string> | null> {
    const map = new Map<string, string>();
    try {
      const rows = await this.prisma.store.findMany({
        where: {
          checkout_settings: {
            path: [EXTERNAL_REVALIDATE_KEY],
            string_starts_with: 'https://',
          },
        },
        select: { slug: true, checkout_settings: true },
      });
      for (const row of rows) {
        const settings: unknown = row.checkout_settings;
        if (!row.slug || !settings || typeof settings !== 'object') continue;
        const raw = (settings as Record<string, unknown>)[
          EXTERNAL_REVALIDATE_KEY
        ];
        if (typeof raw === 'string' && parseExternalRevalidateTarget(raw))
          map.set(row.slug, raw);
      }
    } catch (err) {
      this.logger.warn(
        `External site revalidation: reading the endpoints failed: ${bounded(reason(err))}`,
      );
      return null;
    }
    return map;
  }

  /**
   * POST to the store's own website with a small bounded retry (network
   * errors, timeouts, 408 / 429 / 5xx). A refused address, a redirect or
   * another 4xx is final at once. One warning per final failure, with the
   * host only (never the path, the query or an answer body); never rejects.
   */
  private async deliverExternal(
    slug: string,
    target: string,
    maxAttempts = EXTERNAL_ATTEMPT_DELAYS_MS.length,
  ): Promise<void> {
    const limit = Math.min(maxAttempts, EXTERNAL_ATTEMPT_DELAYS_MS.length);
    let failure = '';
    let attempts = 0;
    for (; attempts < limit; ) {
      const delay = EXTERNAL_ATTEMPT_DELAYS_MS[attempts];
      if (delay > 0) await sleep(delay);
      attempts++;
      try {
        await postExternalRevalidate(
          target,
          slug,
          EXTERNAL_REQUEST_TIMEOUT_MS,
          this.externalDeps,
        );
        return;
      } catch (err) {
        failure = reason(err);
        if (err instanceof ExternalRevalidateError && !err.retryable) break;
      }
    }
    const host = parseExternalRevalidateTarget(target)?.hostname ?? 'unknown';
    this.logger.warn(
      `External site revalidation for store "${slug}" (${host}) failed after ${attempts} attempt(s): ${bounded(failure)}`,
    );
  }
}

/** A failure text short enough for one log line. */
function bounded(text: string): string {
  return text.length > EXTERNAL_LOG_REASON_MAX
    ? `${text.slice(0, EXTERNAL_LOG_REASON_MAX)}...`
    : text;
}

/**
 * The options as trailing arguments of a forwarded call: none when the
 * caller gave none, so a call without options reaches the next method
 * exactly as it did before the options existed.
 */
function rest(options: RevalidateOptions | undefined): [RevalidateOptions?] {
  return options === undefined ? [] : [options];
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
