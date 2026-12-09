import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { StoreAppsService } from '../store-apps/store-apps.service';
import {
  CATALOG_QUOTE_APP_KEY,
  MAIL_EVENT_CUSTOMER,
  MAIL_EVENT_OWNER,
} from './catalog-quote.constants';
import { parseCatalogQuoteSettings } from './catalog-quote-settings';
import { quoteBandOfSnapshot } from './catalog-quote-bands';
import { quoteTaxModeOfSnapshot } from './catalog-quote-pricing';
import {
  buildCustomerMail,
  buildOwnerMail,
  mailLocaleOf,
  type QuoteMailRequest,
} from './quote-mail.templates';

export type QuoteMailTarget = 'owner' | 'customer';

/** Who triggered a send (null = the system, right after the submit). */
export interface QuoteMailActor {
  id: string;
  role: 'OWNER' | 'ADMIN';
}

const DEFAULT_DASHBOARD_URL = 'http://localhost:3002';

const errorName = (err: unknown): string =>
  err instanceof Error ? err.constructor.name : typeof err;

/**
 * The two mails of a quote request (plans/namez-business/PHASE6-DESIGN.md,
 * section 4), sent through the general MailService.send with the store's own
 * sender chain. The events are not part of EVENT_CATALOG.
 *
 * A send never throws: its result is written to the request
 * (`mail_*_status`, `mail_*_at`) with an event row `{ ok }`, and a failure
 * is logged with ids only. Nothing here changes the visitor's answer.
 *
 * The general mail service writes its own log line and delivery-log row
 * (EmailLog) per mail, with the recipient and the subject, as for every mail
 * of the platform. The visitor's company and name are passed as `sensitive`,
 * so they are masked in both; the recipient address is kept there under the
 * delivery log's own retention.
 */
@Injectable()
export class QuoteMailService {
  private readonly logger = new Logger(QuoteMailService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly storeApps: StoreAppsService,
    private readonly config: ConfigService,
  ) {}

  /** Both mails of a new request. Started after the commit, not awaited. */
  async sendForNewRequest(requestId: string): Promise<void> {
    await this.send(requestId, ['owner', 'customer'], null);
  }

  /**
   * Sends the given mails of a request and records each result. Returns
   * which targets were handed to the mail service successfully.
   */
  async send(
    requestId: string,
    targets: readonly QuoteMailTarget[],
    actor: QuoteMailActor | null,
  ): Promise<Record<QuoteMailTarget, boolean | null>> {
    const done: Record<QuoteMailTarget, boolean | null> = {
      owner: null,
      customer: null,
    };
    let loaded: Awaited<ReturnType<QuoteMailService['load']>> = null;
    try {
      loaded = await this.load(requestId);
    } catch (err) {
      this.logger.warn(
        `Quote request ${requestId}: mail data could not be read (${errorName(err)})`,
      );
    }
    for (const target of targets) {
      let ok = false;
      if (loaded) {
        try {
          ok = await this.sendOne(loaded, target);
        } catch (err) {
          // Ids and the error class only: a mail error text can hold an address.
          this.logger.warn(
            `Quote request ${requestId}: ${target} mail failed (${errorName(err)})`,
          );
        }
      }
      done[target] = ok;
      await this.record(requestId, loaded?.storeId ?? null, target, ok, actor);
    }
    return done;
  }

  private async load(requestId: string) {
    const request = await this.prisma.quoteRequest.findUnique({
      where: { id: requestId },
      include: { lines: { orderBy: { position: 'asc' } } },
    });
    if (!request) return null;
    const store = await this.prisma.store.findUnique({
      where: { id: request.store_id },
      select: {
        id: true,
        name: true,
        notification_email: true,
        language_config: { select: { primary_locale: true } },
        creator: { select: { user: { select: { email: true } } } },
      },
    });
    if (!store) return null;
    const settings = parseCatalogQuoteSettings(
      await this.storeApps.getSettings(store.id, CATALOG_QUOTE_APP_KEY),
    );
    const mailRequest: QuoteMailRequest = {
      id: request.id,
      number: request.number,
      name: request.name,
      company: request.company,
      org_number: request.org_number,
      email: request.email,
      phone: request.phone,
      needed_by: request.needed_by,
      print_choice: request.print_choice,
      message: request.message,
      currency: request.currency,
      total_pieces: request.total_pieces,
      estimated_total: Number(request.estimated_total),
      host: request.host,
      tax_mode: quoteTaxModeOfSnapshot(request.pricing),
      band: quoteBandOfSnapshot(request.pricing),
      lines: request.lines.map((l) => ({
        title: l.title,
        model_ref: l.model_ref,
        supplier_ref: l.supplier_ref,
        colour: l.colour,
        size: l.size,
        quantity: l.quantity,
        unit_price: Number(l.unit_price),
        line_total: Number(l.line_total),
        // Stored values of the line: the mail never recomputes a price.
        list_unit_price: Number(l.list_unit_price),
        tier_label: l.tier_label,
        tier_pct: Number(l.tier_pct),
      })),
    };
    const notification = store.notification_email?.trim() || null;
    return {
      storeId: store.id,
      request: mailRequest,
      requestLocale: request.locale,
      settings,
      storeName: store.name,
      storeLocale: store.language_config?.primary_locale ?? null,
      // The store's notifications address wins over the login email
      // (the rule of the order mails).
      ownerEmail: notification || store.creator?.user?.email || null,
      // Shown to the customer only when the store set one: the owner's
      // login email is never put into a customer mail.
      contactEmail: notification,
    };
  }

  private async sendOne(
    d: NonNullable<Awaited<ReturnType<QuoteMailService['load']>>>,
    target: QuoteMailTarget,
  ): Promise<boolean> {
    const store = { name: d.storeName, contact_email: d.contactEmail };
    // Text typed by the visitor that a subject or an error text could hold:
    // masked in the application log and in the delivery log.
    const sensitive = [d.request.company, d.request.name].filter(
      (v) => v.length >= 3,
    );
    if (target === 'owner') {
      if (!d.ownerEmail) return false;
      const locale = mailLocaleOf(d.storeLocale);
      const base = (
        this.config.get<string>('DASHBOARD_URL') || DEFAULT_DASHBOARD_URL
      ).replace(/\/+$/, '');
      const built = buildOwnerMail({
        request: d.request,
        store,
        locale,
        texts: d.settings.mail[locale],
        dashboardUrl: `${base}/creator/quote-requests/${d.request.id}`,
      });
      const { sent } = await this.mail.send({
        to: d.ownerEmail,
        subject: built.subject,
        html: built.html,
        text: built.text,
        storeId: d.storeId,
        brandFooter: { storeName: d.storeName, locale },
        event: MAIL_EVENT_OWNER,
        sensitive,
      });
      return sent;
    }
    const locale = mailLocaleOf(d.requestLocale);
    const built = buildCustomerMail({
      request: d.request,
      store,
      locale,
      texts: d.settings.mail[locale],
    });
    const { sent } = await this.mail.send({
      to: d.request.email,
      subject: built.subject,
      html: built.html,
      text: built.text,
      storeId: d.storeId,
      brandFooter: {
        storeName: d.storeName,
        customerEmail: d.request.email,
        locale,
      },
      event: MAIL_EVENT_CUSTOMER,
      sensitive,
    });
    return sent;
  }

  /** Result on the request plus an event row. Best effort. */
  private async record(
    requestId: string,
    storeId: string | null,
    target: QuoteMailTarget,
    ok: boolean,
    actor: QuoteMailActor | null,
  ): Promise<void> {
    const status = ok ? 'SENT' : 'FAILED';
    const at = new Date();
    try {
      const updated = await this.prisma.quoteRequest.updateMany({
        where: { id: requestId },
        data:
          target === 'owner'
            ? { mail_owner_status: status, mail_owner_at: at }
            : { mail_customer_status: status, mail_customer_at: at },
      });
      // The request was deleted in the meantime: nothing to attach an event to.
      if (updated.count === 0 || !storeId) return;
      await this.prisma.quoteRequestEvent.create({
        data: {
          request_id: requestId,
          store_id: storeId,
          actor_id: actor?.id ?? null,
          actor_role: actor?.role ?? 'SYSTEM',
          type: actor
            ? 'RESEND'
            : target === 'owner'
              ? 'MAIL_OWNER'
              : 'MAIL_CUSTOMER',
          data: { target, ok },
        },
      });
    } catch (err) {
      this.logger.warn(
        `Quote request ${requestId}: ${target} mail result not saved (${errorName(err)})`,
      );
    }
  }
}
