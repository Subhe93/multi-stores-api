import { randomBytes, randomUUID } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { normalizeHostname } from '../../common/domains/reserved-hosts';
import { TurnstileService } from '../../common/security/turnstile.service';
import { storeCaptchaHosts } from '../../common/security/store-captcha-hosts';
import { PrismaService } from '../../prisma/prisma.service';
import type { MarketContext } from '../markets/market-context';
import { MarketsContextService } from '../markets/markets-context.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import {
  CATALOG_QUOTE_APP_KEY,
  DAILY_CAP_PER_IP,
  DAILY_CAP_PER_STORE,
  MAX_AMOUNT,
  MAX_LINES,
  MAX_QTY_PER_LINE,
  MAX_TOTAL_PIECES,
  QUOTE_DAILY_LIMIT,
  QUOTE_IDEMPOTENCY_CONFLICT,
  QUOTE_REQUESTS_NOT_AVAILABLE,
} from './catalog-quote.constants';
import {
  parseCatalogQuoteSettings,
  type CatalogQuoteSettings,
} from './catalog-quote-settings';
import {
  bandResolverFrom,
  quotePricingSnapshot,
  type QuotePricingSnapshot,
} from './catalog-quote-bands';
import {
  priceQuote,
  quoteTaxModeOf,
  type PricedQuote,
  type QuoteTaxMode,
} from './catalog-quote-pricing';
import {
  CatalogQuotePricingService,
  type QuoteStoreContext,
  type ResolvedQuoteLine,
} from './catalog-quote-pricing.service';
import type {
  PreviewQuoteDto,
  SubmitQuoteRequestDto,
} from './dto/submit-quote.dto';
import { checkContact, type CleanContact } from './quote-contact';
import { QuoteMailService } from './quote-mail.service';
import {
  formatQuoteNumber,
  ipHashOf,
  payloadHashOf,
  quoteYear,
  utcDayStart,
} from './quote-number';

/** Answer of an accepted submit (and of its idempotent replay). */
export interface SubmitQuoteAnswer {
  ok: true;
  number: string | null;
  created_at?: Date;
  currency?: string;
  total_pieces?: number;
  estimated_total?: number;
}

export interface SubmitQuoteResult {
  answer: SubmitQuoteAnswer;
  /** False for the replay of a request that already exists (HTTP 200). */
  created: boolean;
}

export interface PreviewQuoteAnswer {
  currency: string;
  lines: (ResolvedQuoteLine & {
    unit_price: number;
    tier_pct: number;
    tier_label: string | null;
    line_total: number;
  })[];
  /** Variant ids of the request that cannot be requested. */
  unavailable: string[];
  total_pieces: number;
  estimated_total: number;
  /** How the lines were priced: band on or off, its scope and the tiers. */
  pricing: QuotePricingSnapshot;
}

/** A filled honeypot gets a normal-looking answer and stores nothing. */
const HONEYPOT_ANSWER: SubmitQuoteAnswer = { ok: true, number: null };

const LOCALE = /^[a-z]{2}(-[a-z]{2})?$/;

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

const errorName = (err: unknown): string =>
  err instanceof Prisma.PrismaClientKnownRequestError
    ? `${err.constructor.name} ${err.code}`
    : err instanceof Error
      ? err.constructor.name
      : typeof err;

interface StoreRow extends QuoteStoreContext {
  slug: string;
  custom_domain: string | null;
  /** Whether the listed prices hold tax; kept in the request's snapshot. */
  tax_mode: QuoteTaxMode | null;
}

/**
 * Public side of the catalog_quote app: price preview and submit of a quote
 * request (plans/namez-business/PHASE6-DESIGN.md, section 3).
 *
 * The body names variants and quantities only; everything else (prices,
 * titles, totals, the number) is computed here from the database. Nothing is
 * written to any table but the four of this app, and nothing at all before
 * the checks below have passed. No log line of this module and no event row
 * holds a contact value: they carry the request id and the store id only
 * (what the general mail service logs per mail is described in
 * QuoteMailService).
 */
@Injectable()
export class QuoteSubmitService {
  private readonly logger = new Logger(QuoteSubmitService.name);
  /** `<storeId>:<year>` -> ip salt of the counter row (never changes). */
  private readonly salts = new Map<string, string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storeApps: StoreAppsService,
    private readonly markets: MarketsContextService,
    private readonly pricing: CatalogQuotePricingService,
    private readonly mail: QuoteMailService,
    @Optional() private readonly turnstile?: TurnstileService,
  ) {}

  /** Overridable clock (specs). */
  protected now(): Date {
    return new Date();
  }

  // -- Preview ---------------------------------------------------------------

  /** Priced lines of a basket. Reads only. */
  async preview(
    storeId: string,
    dto: PreviewQuoteDto,
  ): Promise<PreviewQuoteAnswer> {
    const lines = this.mergedLines(dto.lines);
    // The bands come from the store's settings, as in submit: one cached read.
    const settings = await this.settingsOf(storeId);
    const store = await this.storeOf(storeId);
    const market = await this.markets.resolve(store.id, dto.market_key);
    const resolved = await this.pricing.resolveLines(
      store,
      market,
      lines,
      this.localeOf(dto.locale, store),
    );
    const priced = this.price(resolved.lines, resolved.currency, settings);
    return {
      currency: resolved.currency,
      lines: resolved.lines.map((line, i) => ({
        ...line,
        list_unit_price: priced.lines[i].list_unit_price,
        unit_price: priced.lines[i].unit_price,
        tier_pct: priced.lines[i].tier_pct,
        tier_label: priced.lines[i].tier_label,
        line_total: priced.lines[i].line_total,
      })),
      unavailable: resolved.unavailable,
      total_pieces: priced.total_pieces,
      estimated_total: priced.estimated_total,
      pricing: quotePricingSnapshot(priced, settings, resolved.currency),
    };
  }

  // -- Submit ----------------------------------------------------------------

  async submit(
    storeId: string,
    dto: SubmitQuoteRequestDto,
    meta: { ip: string | null },
  ): Promise<SubmitQuoteResult> {
    // 1. Honeypot: a normal-looking answer, nothing read, stored or sent.
    if (typeof dto.website === 'string' && dto.website.trim() !== '') {
      return { answer: HONEYPOT_ANSWER, created: true };
    }
    const now = this.now();
    const settings = await this.settingsOf(storeId);

    // 2. Rules a person can break, before the captcha: a rejected form must
    //    not burn the (single-use) captcha answer of a real person.
    const checked = checkContact(dto.contact, settings, now);
    if (!checked.ok) {
      throw new UnprocessableEntityException({
        code: 'QUOTE_CONTACT_INVALID',
        message: 'Some contact fields are missing or not valid.',
        fields: checked.fields,
      });
    }
    const contact = checked.contact;
    const lines = this.mergedLines(dto.lines);

    // 3. Idempotency: the same key with the same body is the first answer
    //    again (no second request, no second mail); with another body, 409.
    //    Before the captcha: a retry after a lost answer carries a captcha
    //    answer that was already used.
    const payloadHash = payloadHashOf({
      lines: [...lines].sort((a, b) =>
        a.variant_id < b.variant_id ? -1 : a.variant_id > b.variant_id ? 1 : 0,
      ),
      contact: {
        ...contact,
        needed_by: contact.needed_by?.toISOString().slice(0, 10) ?? null,
      },
      locale: dto.locale ?? null,
      market_key: dto.market_key ?? null,
    });
    const replay = await this.replayOf(
      storeId,
      dto.idempotency_key,
      payloadHash,
    );
    if (replay) return { answer: replay, created: false };

    // 4. Turnstile: the platform's existing check for storefront forms.
    if (this.turnstile?.customersEnabled) {
      await this.turnstile.verifyCustomer(
        dto.turnstile_token,
        meta.ip,
        await storeCaptchaHosts(this.prisma, storeId),
      );
    }

    // 5. Daily caps, counted from the requests of the store itself.
    const year = quoteYear(now);
    const salt = await this.saltOf(storeId, year);
    const ipHash = ipHashOf(salt, now, meta.ip);
    await this.assertUnderDailyCaps(storeId, ipHash, now);

    // 6. Recompute from the database: which lines may be requested, their
    //    listed prices and the snapshot the request keeps.
    const store = await this.storeOf(storeId);
    const market = await this.markets.resolve(store.id, dto.market_key);
    const locale = this.localeOf(dto.locale, store);
    const resolved = await this.pricing.resolveLines(
      store,
      market,
      lines,
      locale,
    );
    if (resolved.unavailable.length) {
      throw new UnprocessableEntityException({
        code: 'QUOTE_LINES_UNAVAILABLE',
        message: 'Some lines of the request are no longer available.',
        unavailable: resolved.unavailable,
      });
    }
    const priced = this.price(resolved.lines, resolved.currency, settings);

    // 7. One transaction: the number, the request, its lines, the event.
    let created: { id: string; number: string; created_at: Date };
    try {
      created = await this.store(
        {
          store,
          market,
          settings,
          contact,
          locale,
          host: this.hostOf(dto.hostname, store, market),
          ipHash,
          idempotencyKey: dto.idempotency_key,
          payloadHash,
          year,
          salt,
          now,
        },
        resolved.lines,
        priced,
        resolved.currency,
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        // Two submits with one key at the same moment: the other one won.
        const other = await this.replayOf(
          storeId,
          dto.idempotency_key,
          payloadHash,
        );
        if (other) return { answer: other, created: false };
      }
      if (err instanceof HttpException) throw err;
      // The error text of a failed write can hold the row: log its class only.
      this.logger.error(
        `Quote request of store ${storeId} could not be saved (${errorName(err)})`,
      );
      throw new InternalServerErrorException({
        code: 'QUOTE_SUBMIT_FAILED',
        message: 'The request could not be saved. Please try again.',
      });
    }
    this.logger.log(`Quote request ${created.id} saved for store ${storeId}`);

    // 8. Mails after the commit, not awaited: a slow or failing mail never
    //    changes the visitor's answer (QuoteMailService.send never throws).
    void this.mail.sendForNewRequest(created.id).catch(() => undefined);

    return {
      created: true,
      answer: {
        ok: true,
        number: created.number,
        created_at: created.created_at,
        currency: resolved.currency,
        total_pieces: priced.total_pieces,
        estimated_total: priced.estimated_total,
      },
    };
  }

  // -- Steps -----------------------------------------------------------------

  /**
   * The one price call of preview and submit. The band is built from the
   * store's settings; nothing of it is read from the request body.
   */
  private price(
    lines: ResolvedQuoteLine[],
    currency: string,
    settings: CatalogQuoteSettings,
  ): PricedQuote {
    const priced = priceQuote(lines, {
      currency,
      band: bandResolverFrom(settings),
    });
    // Amounts the columns cannot hold are a too-large request, not an error.
    if (
      priced.estimated_total > MAX_AMOUNT ||
      priced.lines.some((l) => l.line_total > MAX_AMOUNT)
    ) {
      throw this.limitExceeded('amount');
    }
    return priced;
  }

  private limitExceeded(limit: string): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'QUOTE_LIMIT_EXCEEDED',
      message: 'The request is too large.',
      limit,
      max_lines: MAX_LINES,
      max_quantity: MAX_QTY_PER_LINE,
      max_total_pieces: MAX_TOTAL_PIECES,
    });
  }

  /** Duplicate variants merged (first position kept), limits checked. */
  private mergedLines(
    raw: readonly { variant_id: string; quantity: number }[],
  ): { variant_id: string; quantity: number }[] {
    const merged = new Map<string, number>();
    for (const line of raw) {
      merged.set(
        line.variant_id,
        (merged.get(line.variant_id) ?? 0) + line.quantity,
      );
    }
    const lines = [...merged].map(([variant_id, quantity]) => ({
      variant_id,
      quantity,
    }));
    const total = lines.reduce((sum, l) => sum + l.quantity, 0);
    const limit =
      lines.length > MAX_LINES
        ? 'lines'
        : lines.some((l) => l.quantity > MAX_QTY_PER_LINE)
          ? 'quantity'
          : total > MAX_TOTAL_PIECES
            ? 'total_pieces'
            : null;
    if (limit) throw this.limitExceeded(limit);
    return lines;
  }

  private async settingsOf(storeId: string): Promise<CatalogQuoteSettings> {
    const raw = await this.storeApps.getSettings(
      storeId,
      CATALOG_QUOTE_APP_KEY,
    );
    // The app went off between the guard and here: the neutral answer.
    if (raw === null) throw new NotFoundException(QUOTE_REQUESTS_NOT_AVAILABLE);
    return parseCatalogQuoteSettings(raw);
  }

  private async storeOf(storeId: string): Promise<StoreRow> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: {
        id: true,
        slug: true,
        creator_id: true,
        store_type: true,
        currency: true,
        custom_domain: true,
        is_active: true,
        tax_pricing_mode: true,
        language_config: { select: { primary_locale: true } },
      },
    });
    if (!store || !store.is_active) {
      throw new NotFoundException(QUOTE_REQUESTS_NOT_AVAILABLE);
    }
    return {
      id: store.id,
      slug: store.slug,
      creator_id: store.creator_id,
      store_type: store.store_type,
      currency: store.currency,
      custom_domain: store.custom_domain,
      tax_mode: quoteTaxModeOf(store),
      primary_locale: store.language_config?.primary_locale ?? null,
    };
  }

  /** The request locale when it looks like one, else the store's, else 'en'. */
  private localeOf(raw: string | undefined, store: StoreRow): string {
    const locale = (raw ?? '').trim().toLowerCase();
    if (LOCALE.test(locale)) return locale;
    return store.primary_locale ?? 'en';
  }

  /** The host the request names, only when it is one of the store's own. */
  private hostOf(
    raw: string | undefined,
    store: StoreRow,
    market: MarketContext | null,
  ): string | null {
    const host = raw ? normalizeHostname(raw) : '';
    if (host) {
      if (market?.hostnames.includes(host)) return host;
      if (
        store.custom_domain &&
        normalizeHostname(store.custom_domain) === host
      ) {
        return host;
      }
    }
    return market?.primaryHostname ?? null;
  }

  private async replayOf(
    storeId: string,
    idempotencyKey: string,
    payloadHash: string,
  ): Promise<SubmitQuoteAnswer | null> {
    const existing = await this.prisma.quoteRequest.findUnique({
      where: {
        store_id_idempotency_key: {
          store_id: storeId,
          idempotency_key: idempotencyKey,
        },
      },
      select: {
        number: true,
        created_at: true,
        currency: true,
        total_pieces: true,
        estimated_total: true,
        payload_hash: true,
      },
    });
    if (!existing) return null;
    if (existing.payload_hash !== payloadHash) {
      throw new ConflictException(QUOTE_IDEMPOTENCY_CONFLICT);
    }
    return {
      ok: true,
      number: existing.number,
      created_at: existing.created_at,
      currency: existing.currency,
      total_pieces: existing.total_pieces,
      estimated_total: Number(existing.estimated_total),
    };
  }

  /**
   * The store's salt for ip_hash, from its counter row of the year (created
   * on the first request of the year). Kept in memory: it never changes.
   */
  private async saltOf(storeId: string, year: number): Promise<string> {
    const key = `${storeId}:${year}`;
    const known = this.salts.get(key);
    if (known) return known;
    await this.prisma.$executeRaw`
      INSERT INTO "QuoteCounter"
        ("id", "store_id", "year", "last_no", "ip_salt", "updated_at")
      VALUES
        (${randomUUID()}, ${storeId}, ${year}, 0,
         ${randomBytes(32).toString('hex')}, now())
      ON CONFLICT ("store_id", "year") DO NOTHING`;
    const row = await this.prisma.quoteCounter.findUnique({
      where: { store_id_year: { store_id: storeId, year } },
      select: { ip_salt: true },
    });
    if (!row) {
      throw new InternalServerErrorException({
        code: 'QUOTE_SUBMIT_FAILED',
        message: 'The request could not be saved. Please try again.',
      });
    }
    this.salts.set(key, row.ip_salt);
    return row.ip_salt;
  }

  /**
   * The two daily caps. Called once before the recompute (a cheap refusal)
   * and once more inside the transaction, after the counter row lock: there
   * the submits of one store run one at a time, so the caps are exact.
   *
   * A request the owner marked SPAM no longer counts against the store cap
   * (a flood must not keep the form closed for the rest of the day once it
   * is cleaned up); it still counts against its own address.
   */
  private async assertUnderDailyCaps(
    storeId: string,
    ipHash: string | null,
    now: Date,
    db: Pick<Prisma.TransactionClient, 'quoteRequest'> = this.prisma,
  ): Promise<void> {
    const since = utcDayStart(now);
    const [ofStore, ofAddress] = await Promise.all([
      db.quoteRequest.count({
        where: {
          store_id: storeId,
          created_at: { gte: since },
          status: { not: 'SPAM' },
        },
      }),
      // Unknown address: no per-address cap, the store cap still applies.
      ipHash
        ? db.quoteRequest.count({
            where: {
              store_id: storeId,
              ip_hash: ipHash,
              created_at: { gte: since },
            },
          })
        : Promise.resolve(0),
    ]);
    if (ofStore >= DAILY_CAP_PER_STORE || ofAddress >= DAILY_CAP_PER_IP) {
      throw new HttpException(QUOTE_DAILY_LIMIT, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private async store(
    ctx: {
      store: StoreRow;
      market: MarketContext | null;
      settings: CatalogQuoteSettings;
      contact: CleanContact;
      locale: string;
      host: string | null;
      ipHash: string | null;
      idempotencyKey: string;
      payloadHash: string;
      year: number;
      salt: string;
      now: Date;
    },
    lines: ResolvedQuoteLine[],
    priced: PricedQuote,
    currency: string,
  ): Promise<{ id: string; number: string; created_at: Date }> {
    const { store, contact } = ctx;
    return this.prisma.$transaction(async (tx) => {
      // The row lock serializes the submits of one store, and a rollback
      // gives the number back: the sequence has no gaps. The insert branch
      // only runs when the counter row is missing.
      const counted = await tx.$queryRaw<{ last_no: number }[]>`
        INSERT INTO "QuoteCounter"
          ("id", "store_id", "year", "last_no", "ip_salt", "updated_at")
        VALUES
          (${randomUUID()}, ${store.id}, ${ctx.year}, 1, ${ctx.salt}, now())
        ON CONFLICT ("store_id", "year") DO UPDATE
          SET "last_no" = "QuoteCounter"."last_no" + 1, "updated_at" = now()
        RETURNING "last_no"`;
      // Exact caps under the lock (a refusal rolls the number back).
      await this.assertUnderDailyCaps(store.id, ctx.ipHash, ctx.now, tx);
      const seqNo = Number(counted[0].last_no);
      const number = formatQuoteNumber(
        ctx.settings.number_prefix,
        ctx.year,
        seqNo,
      );
      const id = randomUUID();
      const row = await tx.quoteRequest.create({
        data: {
          id,
          store_id: store.id,
          seq_year: ctx.year,
          seq_no: seqNo,
          number,
          name: contact.name,
          company: contact.company,
          org_number: contact.org_number,
          email: contact.email,
          phone: contact.phone,
          message: contact.message,
          needed_by: contact.needed_by,
          print_choice: contact.print_choice,
          locale: ctx.locale,
          host: ctx.host,
          market_id: ctx.market?.id ?? null,
          currency,
          total_pieces: priced.total_pieces,
          estimated_total: priced.estimated_total,
          pricing: {
            ...quotePricingSnapshot(priced, ctx.settings, currency),
            tax_mode: store.tax_mode,
          } as unknown as Prisma.InputJsonValue,
          ip_hash: ctx.ipHash,
          idempotency_key: ctx.idempotencyKey,
          payload_hash: ctx.payloadHash,
          lines: {
            createMany: {
              data: lines.map((line, i) => ({
                store_id: store.id,
                position: i,
                product_id: line.product_id,
                variant_id: line.variant_id,
                title: line.title,
                product_slug: line.product_slug,
                supplier_ref: line.supplier_ref,
                model_ref: line.model_ref,
                colour: line.colour,
                size: line.size,
                options: line.options as unknown as Prisma.InputJsonValue,
                image_url: line.image_url,
                quantity: line.quantity,
                list_unit_price: priced.lines[i].list_unit_price,
                unit_price: priced.lines[i].unit_price,
                tier_label: priced.lines[i].tier_label,
                tier_pct: priced.lines[i].tier_pct,
                line_total: priced.lines[i].line_total,
              })),
            },
          },
          events: {
            create: [{ store_id: store.id, type: 'CREATED' }],
          },
        },
        select: { id: true, number: true, created_at: true },
      });
      return row;
    });
  }
}
