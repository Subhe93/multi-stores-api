import {
  Injectable,
  Logger,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailLogStatus, Prisma, StoreType } from '@prisma/client';
import * as nodemailer from 'nodemailer';
import { PrismaService } from '../../prisma/prisma.service';
import { readStoredCheckoutSettings } from '../stores/checkout-settings';
import { CryptoService } from '../../common/crypto/crypto.service';
import {
  NotificationTemplatesService,
  HTML_VAR_PREFIX,
  htmlVars,
  substitute,
} from '../notification-templates/notification-templates.service';
import {
  passwordResetEmail,
  orderConfirmationEmail,
  orderShippedEmail,
  orderDeliveredEmail,
  orderFulfilledEmail,
  orderCancelledEmail,
  orderRefundedEmail,
  newOrderOwnerEmail,
  productionDigestEmail,
  productionNewOrderEmail,
  welcomeEmail,
  accountCreatedEmail,
  customerLoginLinkEmail,
  esc,
  type EmailBrand,
  OrderConfirmationData,
  OrderShippedData,
  OrderDeliveredData,
  OrderCancelledData,
  OrderRefundedData,
  NewOrderOwnerData,
  ProductionDigestOrder,
  WelcomeData,
  securityAlertEmail,
  type SecurityAlertData,
} from './templates';
import {
  absoluteUrl,
  emailPhrases,
  formatMoney,
  formatTaxLines,
  formatShippingLine,
  renderOrderItems,
  renderOrderTotals,
  renderShippingAddress,
  renderCompanyBlock,
  renderTermsAcceptance,
  formatOrderDate,
  formatPaymentMethod,
  emailSafeLogoPath,
  buildOrderUrl,
  buildStoreUrl,
  loadOrderForEmail,
  customerEmailLocale,
  OrderForEmail,
  type MailAttachment,
  type OrderEmailEvent,
  type OrderMailExtension,
} from './order-mail.helpers';
import type { StoreMailProvider } from './store-mail-provider';
import { deriveNetTotals } from '../taxes/tax.service';
import { SUPPORTED_LOCALES } from '../markets/market.types';
import { StoreAppsService } from '../store-apps/store-apps.service';
import { loadPublicHost } from '../stores/storefront-hosts';
import { PublicStorage } from '../storage/public-storage';
import {
  onboardingEmail,
  ONBOARDING_EVENT_VARIABLES,
  type OnboardingEvent,
} from './onboarding-templates';
import { UserRole } from '@prisma/client';
import { orderRequiresShipping } from '../../common/shipping/requires-shipping';

/** Delivery log retention. */
const EMAIL_LOG_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const EMAIL_LOG_PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;

/** Invoices-app variables a template sample always renders empty. */
const INVOICE_SAMPLE_VARS = [
  'invoice_number',
  'credit_note_number',
  'invoice_url',
  'seller_block_html',
  'seller_block_text',
  'seller_legal_line',
] as const;

/** Customer emails that may carry extension attachments (invoices app). */
const ATTACHMENT_EVENTS: ReadonlySet<OrderEmailEvent> = new Set([
  'order_confirmation',
  'order_delivered',
  // Fulfilment of a non-shipping order: a COD invoice attaches here too.
  'order_fulfilled',
  'order_refunded',
  'order_cancelled',
]);

/** Draft (or stored) template to render with sample data. */
interface TemplateSampleInput {
  event: string;
  locale?: string;
  subject?: string;
  body_html?: string;
  body_text?: string;
}

/** What the delivery log records about a message, besides the outcome. */
interface MailMeta {
  to: string;
  subject: string;
  storeId?: string;
  orderId?: string;
  event?: string;
  /**
   * Secret values carried by the message (an account's password). They are
   * masked wherever the message is described outside the mail itself: the
   * delivery log and the application log.
   */
  sensitive?: string[];
}

/** Replace every secret in a log line with a mask. */
export function redactSecrets(text: string, secrets?: string[]): string {
  if (!secrets?.length) return text;
  return secrets
    .filter((secret) => secret.length > 0)
    .reduce((out, secret) => out.split(secret).join('[redacted]'), text);
}

/** The supported base language of a locale tag, or undefined. */
function supportedLang(raw: string | null | undefined): string | undefined {
  const lang = (raw ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return (SUPPORTED_LOCALES as readonly string[]).includes(lang)
    ? lang
    : undefined;
}

interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  /** Set on the PLATFORM config only — used for fallback-sender branding. */
  platformName?: string;
}

/**
 * Force a display name onto an RFC-5322 from value, keeping the address part.
 * "no-reply@x.com" or "Old Name <no-reply@x.com>" + "Acme" → "Acme" <no-reply@x.com>.
 */
function withDisplayName(from: string, name: string): string {
  const clean = name.replace(/[\r\n"<>\\]/g, '').trim();
  if (!clean) return from;
  const match = from.match(/<([^<>]+)>\s*$/);
  const address = (match ? match[1] : from).trim();
  if (!address) return from;
  return `"${clean}" <${address}>`;
}

/**
 * Localized platform-attribution footer, appended ONLY when a store's email
 * goes out through the PLATFORM sender (store has no SMTP of its own, or its
 * SMTP failed). Soft product marketing, Shopify-style — a store sending under
 * its own SMTP stays fully white-label.
 */
export const FOOTER_PHRASES: Record<string, { sentTo: string; powered: string }> = {
  en: {
    sentTo: 'This email was sent to {email} on behalf of {store}.',
    powered: 'Delivered by {platform}',
  },
  ar: {
    sentTo: 'أُرسل هذا البريد إلى {email} بالنيابة عن متجر {store}.',
    powered: 'يُرسل عبر منصة {platform}',
  },
  tr: {
    sentTo: 'Bu e-posta {store} adına {email} adresine gönderildi.',
    powered: '{platform} tarafından iletildi',
  },
  de: {
    sentTo: 'Diese E-Mail wurde im Auftrag von {store} an {email} gesendet.',
    powered: 'Zugestellt über {platform}',
  },
  fr: {
    sentTo: 'Cet e-mail a été envoyé à {email} de la part de {store}.',
    powered: 'Distribué par {platform}',
  },
  sv: {
    sentTo: 'Det här mejlet skickades till {email} på uppdrag av {store}.',
    powered: 'Levereras av {platform}',
  },
  ku: {
    sentTo: 'Ev e-name li ser navê {store} ji {email} re hat şandin.',
    powered: 'Bi rêya {platform} hat şandin',
  },
};

function escapeHtml(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Token substitution via split/join — String.replace interprets `$&` / `$'`
// patterns in the replacement string, which user-controlled names/emails could
// contain and silently corrupt the output.
function sub(template: string, token: string, value: string): string {
  return template.split(token).join(value);
}

function appendPlatformFooter(
  html: string,
  platformName: string,
  footer: { storeName?: string; customerEmail?: string; locale?: string },
): string {
  const lang = (footer.locale || 'en').slice(0, 2).toLowerCase();
  const phrases = FOOTER_PHRASES[lang] || FOOTER_PHRASES.en;
  const lines: string[] = [];
  if (footer.customerEmail && footer.storeName) {
    lines.push(
      sub(
        sub(phrases.sentTo, '{email}', escapeHtml(footer.customerEmail)),
        '{store}',
        escapeHtml(footer.storeName),
      ),
    );
  }
  lines.push(
    sub(
      phrases.powered,
      '{platform}',
      `<strong>${escapeHtml(platformName)}</strong>`,
    ),
  );
  const block =
    `<div dir="${lang === 'ar' ? 'rtl' : 'ltr'}" style="max-width:560px;margin:16px auto 0;padding:12px 16px 20px;border-top:1px solid #e4e4e7;font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:1.7;color:#a1a1aa;text-align:center;">` +
    lines.map((l) => `<p style="margin:2px 0;">${l}</p>`).join('') +
    `</div>`;
  // Keep the document valid when the template is a full HTML page. A replacer
  // FUNCTION sidesteps `$`-pattern interpretation in the block content.
  const closing = /<\/body>/i;
  if (closing.test(html)) return html.replace(closing, () => `${block}</body>`);
  return html + block;
}

/**
 * Central transactional email service (SMTP via nodemailer). Settings are
 * admin-managed in PlatformConfig (DB) and fall back to the SMTP_ / MAIL_FROM
 * environment variables when unset. The transporter is built lazily and rebuilt
 * only when the settings change. When SMTP is not configured the service
 * degrades gracefully: it logs what it would have sent instead of throwing, so
 * local/dev flows keep working. Sending failures are logged and never thrown
 * (email is best-effort) — except sendTest, which surfaces the error to the admin.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  // One transporter per distinct SMTP config: the platform's, plus one for each
  // independent store sending under its own domain.
  private transporters = new Map<string, nodemailer.Transporter>();
  // Apps that add variables / attachments to order emails (invoices app).
  private readonly orderExtensions: OrderMailExtension[] = [];
  // API senders tried before the store's SMTP (Zoho Mail app).
  private readonly storeProviders: StoreMailProvider[] = [];

  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
    private crypto: CryptoService,
    private templates: NotificationTemplatesService,
    // Optional and last: resolves the store's public host for links (the
    // markets app is treated as off without it, e.g. in lean unit wiring).
    @Optional() private readonly storeApps?: StoreAppsService,
    // Public media (email-safe PNG logos); local disk when not injected.
    @Optional() private readonly publicStorage?: PublicStorage,
  ) {}

  /** `<logo>.svg` → `<logo>.email.png` through the public storage. */
  private emailLogo(logoUrl: string): Promise<string> {
    return emailSafeLogoPath(logoUrl, this.publicStorage);
  }

  /**
   * Absolute, email-safe (PNG) URL of a store logo for builders outside this
   * service (M183 review mails); undefined without a logo. Same result as the
   * logo of the order emails.
   */
  async emailLogoUrl(
    logoUrl: string | null | undefined,
  ): Promise<string | undefined> {
    if (!logoUrl) return undefined;
    const publicBase =
      this.config.get<string>('PUBLIC_API_URL') || 'http://localhost:3001';
    return absoluteUrl(await this.emailLogo(logoUrl), publicBase);
  }

  /** Register an order-email extension (see OrderMailExtension). */
  registerOrderMailExtension(extension: OrderMailExtension): void {
    this.orderExtensions.push(extension);
  }

  /** Register a store mail provider (see StoreMailProvider). */
  registerStoreMailProvider(provider: StoreMailProvider): void {
    this.storeProviders.push(provider);
  }

  /**
   * A store's own sender, when it has one. Only INDEPENDENT stores may send
   * under their own domain, and the check is re-run here at send time so a
   * store switched back to marketplace immediately reverts to the platform
   * sender without anyone having to clear its settings.
   */
  private async resolveStoreConfig(
    storeId: string,
  ): Promise<SmtpConfig | null> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { store_type: true, name: true, mail_settings: true },
    });
    if (!store || store.store_type !== StoreType.INDEPENDENT) return null;

    const s = store.mail_settings;
    if (!s || !s.enabled || !s.smtp_host) return null;

    return {
      host: s.smtp_host,
      port: s.smtp_port ?? 587,
      secure: s.smtp_secure,
      user: s.smtp_user || undefined,
      pass: this.crypto.decrypt(s.smtp_pass) || undefined,
      // Without an explicit from, use the SMTP account itself so the message
      // still has a plausible sender under the creator's own domain.
      from: s.mail_from || s.smtp_user || `${store.name} <no-reply@localhost>`,
    };
  }

  /** Resolve SMTP settings: DB (admin) first, then environment. */
  private async resolveConfig(): Promise<SmtpConfig | null> {
    const cfg = await this.prisma.platformConfig.findFirst({
      select: {
        smtp_host: true,
        smtp_port: true,
        smtp_secure: true,
        smtp_user: true,
        smtp_pass: true,
        mail_from: true,
        platform_name: true,
      },
    });

    // The admin-configurable platform name doubles as the sender display name
    // for every platform-sent email (Admin → Settings → Platform Info).
    const platformName = cfg?.platform_name?.trim() || 'ShopsDoor';

    // Pick a single source so host/port/secure/user/pass never mix DB + env:
    // if the admin has saved a host in the DB, the whole SMTP config comes from
    // the DB; otherwise it all comes from the environment.
    const from = withDisplayName(
      cfg?.mail_from ||
        this.config.get<string>('MAIL_FROM') ||
        'no-reply@localhost',
      platformName,
    );

    if (cfg?.smtp_host) {
      return {
        host: cfg.smtp_host,
        port: cfg.smtp_port ?? 587,
        secure: cfg.smtp_secure,
        user: cfg.smtp_user || undefined,
        // Password is encrypted at rest; decrypt before handing it to nodemailer.
        pass: this.crypto.decrypt(cfg.smtp_pass) || undefined,
        from,
        platformName,
      };
    }

    const envHost = this.config.get<string>('SMTP_HOST');
    if (!envHost) return null;
    return {
      host: envHost,
      port: Number(this.config.get<string>('SMTP_PORT') || 587),
      secure: this.config.get<string>('SMTP_SECURE') === 'true',
      user: this.config.get<string>('SMTP_USER') || undefined,
      pass: this.config.get<string>('SMTP_PASS') || undefined,
      from,
      platformName,
    };
  }

  /**
   * Build (or reuse) a transporter for a resolved config. Keyed by the settings
   * themselves rather than kept in a single slot, because stores now send under
   * their own senders and alternating between them would otherwise rebuild the
   * transport on every message.
   */
  private transporterFor(cfg: SmtpConfig): nodemailer.Transporter {
    const signature = JSON.stringify([
      cfg.host,
      cfg.port,
      cfg.secure,
      cfg.user,
      cfg.pass,
    ]);
    const cached = this.transporters.get(signature);
    if (cached) return cached;
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    });
    this.transporters.set(signature, transporter);
    return transporter;
  }

  private async getTransporter(): Promise<{
    transporter: nodemailer.Transporter;
    from: string;
  } | null> {
    const cfg = await this.resolveConfig();
    if (!cfg) return null;
    return { transporter: this.transporterFor(cfg), from: cfg.from };
  }

  async isConfigured(): Promise<boolean> {
    return (await this.resolveConfig()) !== null;
  }

  /**
   * Admin-configured platform name — the single source every email inherits
   * its platform branding from, independent of whether SMTP is configured.
   */
  private async platformDisplayName(): Promise<string> {
    const cfg = await this.prisma.platformConfig.findFirst({
      select: { platform_name: true },
    });
    return cfg?.platform_name?.trim() || 'ShopsDoor';
  }

  async send(opts: {
    to: string;
    subject: string;
    html: string;
    text?: string;
    /** Send under this store's own sender when it has one configured. */
    storeId?: string;
    /**
     * Store/customer context for the platform-attribution footer. Applied ONLY
     * when the message actually goes out through the platform sender — a store
     * sending under its own SMTP stays fully white-label.
     */
    brandFooter?: {
      storeName?: string;
      customerEmail?: string;
      locale?: string;
    };
    /** Template/event key and order, recorded in the delivery log. */
    event?: string;
    orderId?: string;
    /** Files to attach; passed to nodemailer only when non-empty. */
    attachments?: MailAttachment[];
    /** Secrets to keep out of the delivery and application logs. */
    sensitive?: string[];
    /**
     * Skip the store's own senders (Zoho app, store SMTP) even with a
     * storeId: for messages carrying account secrets, which must not pass
     * through (or be kept in the sent folder of) a tenant-controlled mailbox.
     * The storeId still brands the footer and tags the delivery log.
     */
    platformSenderOnly?: boolean;
  }): Promise<{ sent: boolean }> {
    const storeSenderId = opts.platformSenderOnly ? undefined : opts.storeId;
    // An app-provided sender (Zoho Mail) goes first; when it fails the
    // message continues down the usual store SMTP → platform path.
    if (storeSenderId && this.storeProviders.length) {
      for (const provider of this.storeProviders) {
        if (await this.tryProvider(provider, storeSenderId, opts)) {
          return { sent: true };
        }
      }
    }

    const storeCfg = storeSenderId
      ? await this.resolveStoreConfig(storeSenderId)
      : null;

    if (storeCfg) {
      const ok = await this.trySend(storeCfg, opts, 'store');
      if (ok) return { sent: true };
      // A store's own sender failing must not cost the customer their email —
      // fall through to the platform sender for this message. The creator sees
      // the real error when they run a test from the dashboard.
      this.logger.warn(
        `Store ${opts.storeId} sender failed for "${redactSecrets(opts.subject, opts.sensitive)}" — retrying via the platform sender`,
      );
    }

    const platformCfg = await this.resolveConfig();
    if (!platformCfg) {
      this.logger.warn(
        `[mail:not-configured] Would send "${redactSecrets(opts.subject, opts.sensitive)}" to ${opts.to}`,
      );
      await this.logDelivery(opts, {
        status: EmailLogStatus.SKIPPED,
        error: 'Email (SMTP) is not configured',
      });
      return { sent: false };
    }
    const html =
      opts.brandFooter && platformCfg.platformName
        ? appendPlatformFooter(
            opts.html,
            platformCfg.platformName,
            opts.brandFooter,
          )
        : opts.html;
    return {
      sent: await this.trySend(platformCfg, { ...opts, html }, 'platform'),
    };
  }

  /** True when the provider sent; false when it failed or did not apply. */
  private async tryProvider(
    provider: StoreMailProvider,
    storeId: string,
    opts: MailMeta & {
      html: string;
      text?: string;
      attachments?: MailAttachment[];
    },
  ): Promise<boolean> {
    let result: Awaited<ReturnType<StoreMailProvider['sendForStore']>>;
    try {
      result = await provider.sendForStore(storeId, {
        to: opts.to,
        subject: opts.subject,
        html: opts.html,
        text: opts.text,
        attachments: opts.attachments,
      });
    } catch (err) {
      result = {
        sent: false,
        host: provider.via,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (!result) return false;
    if (result.sent) {
      await this.logDelivery(opts, {
        status: EmailLogStatus.SENT,
        via: provider.via,
        host: result.host,
      });
      return true;
    }
    this.logger.warn(
      `Store ${storeId} ${provider.via} sender failed for "${redactSecrets(opts.subject, opts.sensitive)}" — falling back: ${redactSecrets(result.error ?? '', opts.sensitive)}`,
    );
    await this.logDelivery(opts, {
      status: EmailLogStatus.FAILED,
      via: provider.via,
      host: result.host,
      error: result.error,
    });
    return false;
  }

  private async trySend(
    cfg: SmtpConfig,
    opts: MailMeta & {
      html: string;
      text?: string;
      attachments?: MailAttachment[];
    },
    via: 'store' | 'platform',
  ): Promise<boolean> {
    try {
      // `attachments` only when there are some, so every other message is
      // handed to nodemailer exactly as before.
      await this.transporterFor(cfg).sendMail({
        from: cfg.from,
        to: opts.to,
        subject: opts.subject,
        html: opts.html,
        text: opts.text,
        ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      });
      await this.logDelivery(opts, {
        status: EmailLogStatus.SENT,
        via,
        host: cfg.host,
      });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed to send "${redactSecrets(opts.subject, opts.sensitive)}" to ${opts.to} via ${cfg.host}: ${redactSecrets(message, opts.sensitive)}`,
      );
      await this.logDelivery(opts, {
        status: EmailLogStatus.FAILED,
        via,
        host: cfg.host,
        error: message,
      });
      return false;
    }
  }

  // ── Delivery log ───────────────────────────────────────────────────────────

  private lastLogPruneAt = 0;

  /**
   * Record one delivery attempt. Best-effort like the mail itself: a logging
   * failure must never cost anyone their email, so it is swallowed.
   * Only metadata is stored (never the body), and any `sensitive` value is
   * masked in the subject and error, so a password can never land here.
   */
  private async logDelivery(
    meta: MailMeta,
    outcome: {
      status: EmailLogStatus;
      /** 'store' | 'platform' | a provider's via (e.g. 'zoho'). */
      via?: string;
      host?: string;
      error?: string;
    },
  ): Promise<void> {
    try {
      await this.prisma.emailLog.create({
        data: {
          store_id: meta.storeId ?? null,
          order_id: meta.orderId ?? null,
          event: meta.event ?? null,
          recipient: meta.to,
          subject: redactSecrets(meta.subject, meta.sensitive).slice(0, 300),
          status: outcome.status,
          via: outcome.via ?? null,
          smtp_host: outcome.host ?? null,
          error: outcome.error
            ? redactSecrets(outcome.error, meta.sensitive).slice(0, 1000)
            : null,
        },
      });
      const now = Date.now();
      if (now - this.lastLogPruneAt > EMAIL_LOG_PRUNE_EVERY_MS) {
        this.lastLogPruneAt = now;
        await this.prisma.emailLog.deleteMany({
          where: { created_at: { lt: new Date(now - EMAIL_LOG_RETENTION_MS) } },
        });
      }
    } catch (err) {
      this.logger.warn(
        `Could not write the email delivery log: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * One page of the delivery log, newest first. `storeId` pins the listing to
   * one store (the creator endpoint); without it the admin sees everything
   * and may filter by store.
   */
  async listLogs(
    query: {
      page?: string;
      limit?: string;
      status?: string;
      q?: string;
      store_id?: string;
    },
    storeId?: string,
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));

    const where: Prisma.EmailLogWhereInput = {};
    if (storeId) where.store_id = storeId;
    else if (query.store_id) where.store_id = query.store_id;
    if (
      query.status === EmailLogStatus.SENT ||
      query.status === EmailLogStatus.FAILED ||
      query.status === EmailLogStatus.SKIPPED
    ) {
      where.status = query.status;
    }
    const q = query.q?.trim();
    if (q) {
      where.OR = [
        { recipient: { contains: q, mode: 'insensitive' } },
        { subject: { contains: q, mode: 'insensitive' } },
      ];
    }

    const [rows, total, failed] = await Promise.all([
      this.prisma.emailLog.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.emailLog.count({ where }),
      this.prisma.emailLog.count({
        where: {
          ...(storeId ? { store_id: storeId } : {}),
          status: { in: [EmailLogStatus.FAILED, EmailLogStatus.SKIPPED] },
          created_at: { gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
        },
      }),
    ]);

    const storeIds = [
      ...new Set(rows.map((r) => r.store_id).filter((v): v is string => !!v)),
    ];
    const stores = storeIds.length
      ? await this.prisma.store.findMany({
          where: { id: { in: storeIds } },
          select: { id: true, name: true, slug: true },
        })
      : [];
    const storeById = new Map(stores.map((st) => [st.id, st]));

    return {
      items: rows.map((r) => ({
        id: r.id,
        created_at: r.created_at,
        recipient: r.recipient,
        subject: r.subject,
        event: r.event,
        status: r.status,
        via: r.via,
        smtp_host: r.smtp_host,
        error: r.error,
        order_id: r.order_id,
        store: r.store_id ? (storeById.get(r.store_id) ?? null) : null,
      })),
      total,
      page,
      limit,
      // Failed or skipped in the last 7 days, for the page's warning line.
      failed_last_7_days: failed,
    };
  }

  /**
   * Security alert (payment keys / 2FA changed). Always via the platform
   * sender, never a tenant-controlled mailbox, and never carries a secret.
   */
  async sendSecurityAlert(
    to: string,
    data: Omit<SecurityAlertData, 'platformName'>,
    locale?: string,
  ) {
    const parts = securityAlertEmail(
      { ...data, platformName: await this.platformDisplayName() },
      locale,
    );
    return this.send({
      to,
      ...parts,
      event: 'security_alert',
      platformSenderOnly: true,
    });
  }

  async sendPasswordReset(to: string, resetUrl: string, locale?: string) {
    // Try the admin-managed template first; fall back to the bundled default
    // so a missing/disabled DB template never silently breaks password reset.
    const rendered = await this.templates.render('password_reset', locale, {
      platform_name: await this.platformDisplayName(),
      reset_url: resetUrl,
    });
    if (rendered)
      return this.send({ to, ...rendered, event: 'password_reset' });
    const fallback = passwordResetEmail(
      resetUrl,
      { platformName: await this.platformDisplayName() },
      locale,
    );
    return this.send({ to, ...fallback, event: 'password_reset' });
  }

  /**
   * Build the `{{order_button}}` HTML and `{{order_url_text}}` plaintext snippet
   * shared by every order email. Returns empty strings when there's no URL so
   * the template can just include the placeholder unconditionally.
   */
  private orderCta(orderUrl: string | undefined, label: string) {
    if (!orderUrl) return { html: '', text: '' };
    return {
      html: `<p style="margin:20px 0;"><a href="${orderUrl}" style="display:inline-block;background:#18181b;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 20px;border-radius:8px;">${label}</a></p>`,
      text: `\n\n${label}: ${orderUrl}`,
    };
  }

  async sendOrderConfirmation(
    to: string,
    data: OrderConfirmationData,
    locale?: string,
  ) {
    const phrases = emailPhrases(locale);
    const paymentLine = data.paid ? phrases.paid : phrases.cod;
    const cta = this.orderCta(data.orderUrl, phrases.viewOrder);
    // M190: the terms-acceptance line travels with the order button, the
    // one placeholder every confirmation template prints (it is rendered
    // even without an order link), so templates stored before the line
    // existed show it too. Empty for an order without an acceptance.
    const termsHtml = data.extraVars?.terms_acceptance_html ?? '';
    const termsText = data.extraVars?.terms_acceptance_text ?? '';

    const rendered = await this.templates.render(
      'order_confirmation',
      locale,
      {
        ...(data.extraVars ?? {}),
        store_name: data.storeName ?? '',
        order_number: data.orderNumber,
        total: data.total,
        shipping_line: data.shippingLine ?? '',
        tax_line: data.taxLine ?? '',
        payment_line: paymentLine,
        order_button: cta.html + termsHtml,
        order_url_text: cta.text + termsText,
        items_html: data.itemsHtml ?? '',
        items_text: data.itemsText ?? '',
      },
      data.storeId,
    );
    const brandFooter = {
      storeName: data.storeName,
      customerEmail: to,
      locale,
    };
    if (rendered)
      return this.send({
        to,
        ...rendered,
        storeId: data.storeId,
        brandFooter,
        event: 'order_confirmation',
        orderId: data.orderId,
        attachments: data.attachments,
      });
    return this.send({
      to,
      ...orderConfirmationEmail({
        ...data,
        ...(termsHtml ? { termsHtml, termsText } : {}),
      }),
      storeId: data.storeId,
      brandFooter,
      event: 'order_confirmation',
      orderId: data.orderId,
      attachments: data.attachments,
    });
  }

  async sendOrderShipped(to: string, data: OrderShippedData, locale?: string) {
    const phrases = emailPhrases(locale);
    const cta = this.orderCta(data.orderUrl, phrases.viewOrder);

    const rendered = await this.templates.render(
      'order_shipped',
      locale,
      {
        ...(data.extraVars ?? {}),
        store_name: data.storeName ?? '',
        order_number: data.orderNumber,
        tracking_number: data.trackingNumber ?? '',
        tracking_url: data.trackingUrl ?? '',
        order_button: cta.html,
        order_url_text: cta.text,
        items_html: data.itemsHtml ?? '',
        items_text: data.itemsText ?? '',
      },
      data.storeId,
    );
    const brandFooter = {
      storeName: data.storeName,
      customerEmail: to,
      locale,
    };
    if (rendered)
      return this.send({
        to,
        ...rendered,
        storeId: data.storeId,
        brandFooter,
        event: 'order_shipped',
        orderId: data.orderId,
      });
    return this.send({
      to,
      ...orderShippedEmail(data),
      storeId: data.storeId,
      brandFooter,
      event: 'order_shipped',
      orderId: data.orderId,
    });
  }

  async sendOrderDelivered(
    to: string,
    data: OrderDeliveredData,
    locale?: string,
  ) {
    const phrases = emailPhrases(locale);
    const cta = this.orderCta(data.orderUrl, phrases.viewOrder);

    const rendered = await this.templates.render(
      'order_delivered',
      locale,
      {
        ...(data.extraVars ?? {}),
        store_name: data.storeName ?? '',
        order_number: data.orderNumber,
        order_button: cta.html,
        order_url_text: cta.text,
        items_html: data.itemsHtml ?? '',
        items_text: data.itemsText ?? '',
      },
      data.storeId,
    );
    const brandFooter = {
      storeName: data.storeName,
      customerEmail: to,
      locale,
    };
    if (rendered)
      return this.send({
        to,
        ...rendered,
        storeId: data.storeId,
        brandFooter,
        event: 'order_delivered',
        orderId: data.orderId,
        attachments: data.attachments,
      });
    return this.send({
      to,
      ...orderDeliveredEmail(data),
      storeId: data.storeId,
      brandFooter,
      event: 'order_delivered',
      orderId: data.orderId,
      attachments: data.attachments,
    });
  }

  /**
   * Fulfilment email of an order that required no shipping: the same
   * variables as sendOrderDelivered, under the `order_fulfilled` event.
   */
  async sendOrderFulfilled(
    to: string,
    data: OrderDeliveredData,
    locale?: string,
  ) {
    const phrases = emailPhrases(locale);
    const cta = this.orderCta(data.orderUrl, phrases.viewOrder);

    const rendered = await this.templates.render(
      'order_fulfilled',
      locale,
      {
        ...(data.extraVars ?? {}),
        store_name: data.storeName ?? '',
        order_number: data.orderNumber,
        order_button: cta.html,
        order_url_text: cta.text,
        items_html: data.itemsHtml ?? '',
        items_text: data.itemsText ?? '',
      },
      data.storeId,
    );
    const brandFooter = {
      storeName: data.storeName,
      customerEmail: to,
      locale,
    };
    if (rendered)
      return this.send({
        to,
        ...rendered,
        storeId: data.storeId,
        brandFooter,
        event: 'order_fulfilled',
        orderId: data.orderId,
        attachments: data.attachments,
      });
    return this.send({
      to,
      ...orderFulfilledEmail(data),
      storeId: data.storeId,
      brandFooter,
      event: 'order_fulfilled',
      orderId: data.orderId,
      attachments: data.attachments,
    });
  }

  async sendOrderCancelled(
    to: string,
    data: OrderCancelledData,
    locale?: string,
  ) {
    const phrases = emailPhrases(locale);
    const cta = this.orderCta(data.orderUrl, phrases.viewOrder);

    const rendered = await this.templates.render(
      'order_cancelled',
      locale,
      {
        ...(data.extraVars ?? {}),
        store_name: data.storeName ?? '',
        order_number: data.orderNumber,
        reason: data.reason ?? '',
        order_button: cta.html,
        order_url_text: cta.text,
        items_html: data.itemsHtml ?? '',
        items_text: data.itemsText ?? '',
      },
      data.storeId,
    );
    const brandFooter = {
      storeName: data.storeName,
      customerEmail: to,
      locale,
    };
    if (rendered)
      return this.send({
        to,
        ...rendered,
        storeId: data.storeId,
        brandFooter,
        event: 'order_cancelled',
        orderId: data.orderId,
        attachments: data.attachments,
      });
    return this.send({
      to,
      ...orderCancelledEmail(data),
      storeId: data.storeId,
      brandFooter,
      event: 'order_cancelled',
      orderId: data.orderId,
      attachments: data.attachments,
    });
  }

  async sendOrderRefunded(
    to: string,
    data: OrderRefundedData,
    locale?: string,
  ) {
    const phrases = emailPhrases(locale);
    const cta = this.orderCta(data.orderUrl, phrases.viewOrder);

    const rendered = await this.templates.render(
      'order_refunded',
      locale,
      {
        ...(data.extraVars ?? {}),
        store_name: data.storeName ?? '',
        order_number: data.orderNumber,
        refund_amount: data.refundAmount ?? '',
        order_button: cta.html,
        order_url_text: cta.text,
        items_html: data.itemsHtml ?? '',
        items_text: data.itemsText ?? '',
      },
      data.storeId,
    );
    const brandFooter = {
      storeName: data.storeName,
      customerEmail: to,
      locale,
    };
    if (rendered)
      return this.send({
        to,
        ...rendered,
        storeId: data.storeId,
        brandFooter,
        event: 'order_refunded',
        orderId: data.orderId,
        attachments: data.attachments,
      });
    return this.send({
      to,
      ...orderRefundedEmail(data),
      storeId: data.storeId,
      brandFooter,
      event: 'order_refunded',
      orderId: data.orderId,
      attachments: data.attachments,
    });
  }

  async sendNewOrderToOwner(
    to: string,
    data: NewOrderOwnerData,
    locale?: string,
  ) {
    const cta = this.orderCta(data.orderAdminUrl, 'Open order');

    const rendered = await this.templates.render(
      'new_order_owner',
      locale,
      {
        ...(data.extraVars ?? {}),
        order_number: data.orderNumber,
        total: data.total,
        shipping_line: data.shippingLine ?? '',
        tax_line: data.taxLine ?? '',
        store_name: data.storeName ?? '',
        customer_name: data.customerName ?? data.extraVars?.customer_name ?? '',
        order_button: cta.html,
        order_url_text: cta.text,
        items_html: data.itemsHtml ?? '',
        items_text: data.itemsText ?? '',
      },
      data.storeId,
    );
    // Owner notification: platform attribution only (no "sent to" line — the
    // recipient is the store owner, not a customer).
    const brandFooter = { locale };
    if (rendered)
      return this.send({
        to,
        ...rendered,
        storeId: data.storeId,
        brandFooter,
        event: 'new_order_owner',
        orderId: data.orderId,
      });
    return this.send({
      to,
      ...newOrderOwnerEmail(data),
      storeId: data.storeId,
      brandFooter,
      event: 'new_order_owner',
      orderId: data.orderId,
    });
  }

  // ── Production app (M5.4) staff emails ──────────────────────────────────

  /**
   * "New order to produce" to the store's production address: the store /
   * platform `production_new_order` template when one exists, else the
   * bundled builder. Same order context (items, customer, admin link) as
   * the owner notification. Logged under `production_new_order`.
   */
  async sendProductionNewOrder(
    orderId: string,
    to: string,
    counts: { itemsCount: number; checksCount: number },
  ): Promise<{ sent: boolean }> {
    const order = await loadOrderForEmail(this.prisma, orderId, this.storeApps);
    if (!order) return { sent: false };
    const ctx = await this.orderTemplateContext(order, 'new_order_owner');
    const customerName = await this.customerNameOf(order);
    const data = {
      orderId: order.id,
      storeId: order.storeCtx?.id,
      storeName: order.storeCtx?.name,
      storeLogoUrl: ctx.logoUrl,
      extraVars: ctx.extraVars,
      orderNumber: ctx.orderNumber,
      itemsCount: counts.itemsCount,
      checksCount: counts.checksCount,
      customerName,
      orderAdminUrl: ctx.orderAdminUrl,
      itemsHtml: ctx.items_html,
      itemsText: ctx.items_text,
    };
    const cta = this.orderCta(ctx.orderAdminUrl, 'Open production');
    const rendered = await this.templates.render(
      'production_new_order',
      ctx.locale,
      {
        ...(ctx.extraVars ?? {}),
        order_number: ctx.orderNumber,
        items_count: String(counts.itemsCount),
        checks_count: String(counts.checksCount),
        store_name: order.storeCtx?.name ?? '',
        customer_name: customerName ?? ctx.extraVars?.customer_name ?? '',
        order_button: cta.html,
        order_url_text: cta.text,
        items_html: ctx.items_html,
        items_text: ctx.items_text,
      },
      order.storeCtx?.id,
    );
    return this.send({
      to,
      ...(rendered ?? productionNewOrderEmail(data)),
      storeId: order.storeCtx?.id,
      brandFooter: { locale: ctx.locale },
      event: 'production_new_order',
      orderId: order.id,
    });
  }

  /**
   * Daily digest of the orders still in production (bundled template only;
   * one per store per day, guarded by the caller through the EmailLog
   * event `production_daily_digest`).
   */
  async sendProductionDigest(
    storeId: string,
    to: string,
    input: {
      orders: {
        order_id: string;
        order_number: string;
        status: string;
        created_at: Date;
        total: number;
        done: number;
        state: string;
      }[];
      timezone?: string;
      now?: Date;
    },
  ): Promise<{ sent: boolean }> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { name: true, language_config: true },
    });
    const locale =
      (store?.language_config as { primary_locale?: string } | null)
        ?.primary_locale ?? 'en';
    const dashboardBase = (
      this.config.get<string>('DASHBOARD_URL') || 'http://localhost:3002'
    ).replace(/\/$/, '');
    const dateOf = (d: Date) =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeZone: input.timezone,
      }).format(d);
    const orders: ProductionDigestOrder[] = input.orders.map((o) => ({
      orderNumber: o.order_number,
      status: o.status,
      placedOn: dateOf(o.created_at),
      total: o.total,
      done: o.done,
      state: o.state,
      adminUrl: `${dashboardBase}/creator/orders/${o.order_id}`,
    }));
    return this.send({
      to,
      ...productionDigestEmail({
        storeId,
        storeName: store?.name,
        dateLabel: dateOf(input.now ?? new Date()),
        orders,
        dashboardUrl: `${dashboardBase}/creator/production`,
      }),
      storeId,
      brandFooter: { locale },
      event: 'production_daily_digest',
    });
  }

  /** Customer name from the profile (first/last), best-effort. */
  private async customerNameOf(
    order: OrderForEmail,
  ): Promise<string | undefined> {
    if (!order.customer) return undefined;
    const c = await this.prisma.customer.findUnique({
      where: { id: order.customer.id },
      select: { first_name: true, last_name: true },
    });
    const full = [c?.first_name, c?.last_name].filter(Boolean).join(' ').trim();
    return full || undefined;
  }

  // Signup is a platform event unless a store is given (a guest checkout
  // that created the account): then the mail carries the store's name and
  // goes out under the store's sender when it has one (Phase 3.4).
  async sendWelcome(
    to: string,
    data: WelcomeData,
    locale?: string,
    brand?: Pick<EmailBrand, 'storeId' | 'storeName'>,
  ) {
    const platformName = await this.platformDisplayName();
    const rendered = brand?.storeName
      ? null
      : await this.templates.render('welcome', locale, {
          platform_name: platformName,
          name: data.name ?? '',
          login_url: data.loginUrl ?? '',
        });
    if (rendered) return this.send({ to, ...rendered, event: 'welcome' });
    return this.send({
      to,
      ...welcomeEmail(data, { ...brand, platformName }, locale),
      event: 'welcome',
      ...(brand?.storeId ? { storeId: brand.storeId } : {}),
    });
  }

  /**
   * Platform onboarding emails (SPEC §5): email_verification, welcome_owner,
   * store_live, admin_golive_request, … Rendered from the admin DB template
   * when one exists, else the bundled six-locale wording; always through
   * the platform sender (no store override: these are account/platform
   * messages). `sensitive` masks link secrets out of the logs. Best-effort:
   * never throws.
   */
  async sendOnboarding(
    event: OnboardingEvent,
    to: string,
    vars: Record<string, string | undefined>,
    locale?: string | null,
    opts: { sensitive?: string[] } = {},
  ): Promise<{ sent: boolean }> {
    try {
      const platformName = await this.platformDisplayName();
      const lang = supportedLang(locale) ?? 'en';
      const plain: Record<string, string> = { platform_name: platformName };
      for (const key of ONBOARDING_EVENT_VARIABLES[event]) {
        plain[key] = vars[key] ?? plain[key] ?? '';
      }
      const templateVars: Record<string, string> = { ...plain };
      for (const [key, value] of Object.entries(plain)) {
        templateVars[`${HTML_VAR_PREFIX}${key}`] = esc(value);
      }
      const parts =
        (await this.templates.render(event, lang, templateVars)) ??
        onboardingEmail(event, plain, lang, { platformName });
      return await this.send({
        to,
        ...parts,
        event,
        sensitive: opts.sensitive,
        platformSenderOnly: true,
      });
    } catch (err) {
      this.logger.warn(
        `${event} email to ${to} failed: ${redactSecrets(
          err instanceof Error ? err.message : String(err),
          opts.sensitive,
        )}`,
      );
      return { sent: false };
    }
  }

  /**
   * Who receives admin notifications (D4): PlatformConfig.support_email,
   * else every ACTIVE admin account.
   */
  async adminRecipients(): Promise<string[]> {
    const cfg = await this.prisma.platformConfig.findFirst({
      select: { support_email: true },
    });
    const support = cfg?.support_email?.trim();
    if (support) return [support];
    const admins = await this.prisma.user.findMany({
      where: { role: UserRole.ADMIN, status: 'ACTIVE', store_id: null },
      select: { email: true },
    });
    return [...new Set(admins.map((a) => a.email))];
  }

  /**
   * Login details of an account the platform created for someone (guest
   * checkout, Kustom, admin): email, password and a one-time magic login
   * link. Store-branded (name, logo, footer, delivery log) when a store is
   * given, otherwise a platform email. Always rendered from the platform
   * template and sent through the platform sender: store overrides and
   * store mailboxes never see the secrets.
   *
   * Locale: the requested one when supported, else the store's primary
   * locale, else English. Best-effort: never throws. The password only lives
   * in the message itself; it is masked out of the delivery and app logs.
   */
  async sendAccountCreated(
    to: string,
    vars: {
      name: string;
      email: string;
      password: string;
      magicUrl: string;
      loginUrl: string;
      expiresHours: number;
    },
    locale?: string | null,
    brand?: { storeId: string; storeName: string } | null,
  ): Promise<void> {
    try {
      const platformName = await this.platformDisplayName();
      const store = brand?.storeId
        ? await this.prisma.store.findUnique({
            where: { id: brand.storeId },
            select: {
              logo_url: true,
              language_config: { select: { primary_locale: true } },
            },
          })
        : null;
      const lang =
        supportedLang(locale) ??
        supportedLang(store?.language_config?.primary_locale) ??
        'en';
      const storeName = brand?.storeName?.trim() || platformName;

      const plain: Record<string, string> = {
        platform_name: platformName,
        store_name: storeName,
        name: vars.name ?? '',
        email: vars.email,
        password: vars.password,
        magic_url: vars.magicUrl,
        login_url: vars.loginUrl,
        expires_hours: String(vars.expiresHours),
      };
      // The HTML body gets escaped copies (`html:` overrides), so a name like
      // `<script>` or a URL with quotes can never break the markup.
      const templateVars: Record<string, string> = { ...plain };
      for (const [key, value] of Object.entries(plain)) {
        templateVars[`${HTML_VAR_PREFIX}${key}`] = esc(value);
      }

      // Platform template only (no store override) and, below, the platform
      // sender only: a store-controlled template or mailbox must never see a
      // customer's password or magic link (the account is platform-wide and
      // works on every store). Store branding stays in the body.
      const rendered = await this.templates.render(
        'account_created',
        lang,
        templateVars,
      );

      let parts = rendered;
      if (!parts) {
        const publicBase =
          this.config.get<string>('PUBLIC_API_URL') || 'http://localhost:3001';
        const logoUrl = store?.logo_url
          ? absoluteUrl(await this.emailLogo(store.logo_url), publicBase)
          : undefined;
        parts = accountCreatedEmail(
          {
            name: vars.name,
            email: vars.email,
            password: vars.password,
            magicUrl: vars.magicUrl,
            loginUrl: vars.loginUrl,
            expiresHours: vars.expiresHours,
          },
          brand?.storeId
            ? { storeName, storeLogoUrl: logoUrl, storeId: brand.storeId }
            : { platformName },
          lang,
        );
      }

      await this.send({
        to,
        ...parts,
        ...(brand?.storeId
          ? {
              storeId: brand.storeId,
              brandFooter: { storeName, customerEmail: to, locale: lang },
            }
          : {}),
        event: 'account_created',
        sensitive: [vars.password, vars.magicUrl],
        platformSenderOnly: true,
      });
    } catch (err) {
      // Never surface the vars: they carry the password.
      this.logger.warn(
        `account_created email to ${to} failed: ${redactSecrets(
          err instanceof Error ? err.message : String(err),
          [vars.password, vars.magicUrl],
        )}`,
      );
    }
  }

  /**
   * One-time magic login link for an existing customer, sent by the store
   * owner from the dashboard (event `customer_login_link`). Like
   * account_created it carries a login secret, so it is rendered from the
   * platform template only and sent by the platform sender; store branding
   * stays in the body. Locale: the requested one when supported, else the
   * store's primary locale, else English. Best-effort: never throws, and the
   * link is masked out of the delivery and app logs.
   */
  async sendCustomerLoginLink(
    to: string,
    vars: {
      name: string;
      magicUrl: string;
      loginUrl: string;
      expiresHours: number;
    },
    locale?: string | null,
    brand?: { storeId: string; storeName: string } | null,
  ): Promise<void> {
    try {
      const platformName = await this.platformDisplayName();
      const store = brand?.storeId
        ? await this.prisma.store.findUnique({
            where: { id: brand.storeId },
            select: {
              logo_url: true,
              language_config: { select: { primary_locale: true } },
            },
          })
        : null;
      const lang =
        supportedLang(locale) ??
        supportedLang(store?.language_config?.primary_locale) ??
        'en';
      const storeName = brand?.storeName?.trim() || platformName;

      const plain: Record<string, string> = {
        platform_name: platformName,
        store_name: storeName,
        name: vars.name ?? '',
        magic_url: vars.magicUrl,
        login_url: vars.loginUrl,
        expires_hours: String(vars.expiresHours),
      };
      const templateVars: Record<string, string> = { ...plain };
      for (const [key, value] of Object.entries(plain)) {
        templateVars[`${HTML_VAR_PREFIX}${key}`] = esc(value);
      }

      // Platform template only: a store-controlled template must never see
      // a login link.
      const rendered = await this.templates.render(
        'customer_login_link',
        lang,
        templateVars,
      );

      let parts = rendered;
      if (!parts) {
        const publicBase =
          this.config.get<string>('PUBLIC_API_URL') || 'http://localhost:3001';
        const logoUrl = store?.logo_url
          ? absoluteUrl(await this.emailLogo(store.logo_url), publicBase)
          : undefined;
        parts = customerLoginLinkEmail(
          {
            name: vars.name,
            magicUrl: vars.magicUrl,
            loginUrl: vars.loginUrl,
            expiresHours: vars.expiresHours,
          },
          brand?.storeId
            ? { storeName, storeLogoUrl: logoUrl, storeId: brand.storeId }
            : { platformName },
          lang,
        );
      }

      await this.send({
        to,
        ...parts,
        ...(brand?.storeId
          ? {
              storeId: brand.storeId,
              brandFooter: { storeName, customerEmail: to, locale: lang },
            }
          : {}),
        event: 'customer_login_link',
        sensitive: [vars.magicUrl],
        platformSenderOnly: true,
      });
    } catch (err) {
      this.logger.warn(
        `customer_login_link email to ${to} failed: ${redactSecrets(
          err instanceof Error ? err.message : String(err),
          [vars.magicUrl],
        )}`,
      );
    }
  }

  // ── Order-event dispatcher ─────────────────────────────────────────────────
  // Single entry-point used by orders/payments/auth modules. Loads the order
  // with items + store + customer once, renders the items block, and calls the
  // right sendX method. Best-effort: failures are swallowed by the underlying
  // send() so a mail outage never blocks the order flow.

  async dispatchOrderEmail(
    orderId: string,
    event: OrderEmailEvent,
    extra: {
      trackingNumber?: string;
      trackingUrl?: string;
      reason?: string;
      refundAmount?: number;
    } = {},
  ): Promise<void> {
    const order = await loadOrderForEmail(this.prisma, orderId, this.storeApps);
    if (!order) return;
    // Order trash (M69): a trashed order sends no status mail.
    if (order.deleted_at) return;

    const {
      customerEmail,
      ownerEmail,
      locale,
      currency,
      orderUrl,
      orderAdminUrl,
      items_html,
      items_text,
      orderNumber,
      totalStr,
      shippingLine,
      taxLine,
      taxLines,
      logoUrl,
      extraVars,
    } = await this.orderTemplateContext(
      order,
      event,
      // Markets app: customer emails in the order's storefront locale; the
      // owner notification stays in the store's primary locale.
      event === 'new_order_owner' ? undefined : customerEmailLocale(order),
    );

    // Extension attachments (invoices app) for the customer emails that
    // carry documents; null for every other event or without extensions.
    const attached =
      customerEmail && ATTACHMENT_EVENTS.has(event)
        ? await this.collectAttachments(order, event)
        : null;

    const brand = {
      orderId: order.id,
      storeId: order.storeCtx?.id,
      storeName: order.storeCtx?.name,
      storeLogoUrl: logoUrl,
      extraVars,
      ...(attached ? { attachments: attached.files } : {}),
    };

    // Pick the recipient + payload per event.
    switch (event) {
      case 'order_confirmation': {
        if (!customerEmail) return;
        const result = await this.sendOrderConfirmation(
          customerEmail,
          {
            ...brand,
            orderNumber,
            total: totalStr,
            shippingLine,
            taxLine,
            taxLines,
            paid: order.payment_status === 'paid',
            orderUrl,
            itemsHtml: items_html,
            itemsText: items_text,
          },
          locale,
        );
        await this.afterAttachedSend(result, attached);
        return;
      }
      case 'order_shipped': {
        if (!customerEmail) return;
        await this.sendOrderShipped(
          customerEmail,
          {
            ...brand,
            orderNumber,
            trackingNumber: extra.trackingNumber,
            trackingUrl: extra.trackingUrl,
            orderUrl,
            itemsHtml: items_html,
            itemsText: items_text,
          },
          locale,
        );
        return;
      }
      case 'order_delivered': {
        if (!customerEmail) return;
        const result = await this.sendOrderDelivered(
          customerEmail,
          {
            ...brand,
            orderNumber,
            orderUrl,
            itemsHtml: items_html,
            itemsText: items_text,
          },
          locale,
        );
        await this.afterAttachedSend(result, attached);
        return;
      }
      case 'order_fulfilled': {
        if (!customerEmail) return;
        const result = await this.sendOrderFulfilled(
          customerEmail,
          {
            ...brand,
            orderNumber,
            orderUrl,
            itemsHtml: items_html,
            itemsText: items_text,
          },
          locale,
        );
        await this.afterAttachedSend(result, attached);
        return;
      }
      case 'order_cancelled': {
        if (!customerEmail) return;
        const result = await this.sendOrderCancelled(
          customerEmail,
          {
            ...brand,
            orderNumber,
            reason: extra.reason,
            orderUrl,
            itemsHtml: items_html,
            itemsText: items_text,
          },
          locale,
        );
        await this.afterAttachedSend(result, attached);
        return;
      }
      case 'order_refunded': {
        if (!customerEmail) return;
        const result = await this.sendOrderRefunded(
          customerEmail,
          {
            ...brand,
            orderNumber,
            refundAmount:
              extra.refundAmount !== undefined
                ? formatMoney(extra.refundAmount, currency)
                : undefined,
            orderUrl,
            itemsHtml: items_html,
            itemsText: items_text,
          },
          locale,
        );
        await this.afterAttachedSend(result, attached);
        return;
      }
      case 'new_order_owner': {
        if (!ownerEmail) return;
        // Customer name comes from the customer profile (first/last). Best-effort.
        let customerName: string | undefined;
        if (order.customer) {
          const c = await this.prisma.customer.findUnique({
            where: { id: order.customer.id },
            select: { first_name: true, last_name: true },
          });
          const full = [c?.first_name, c?.last_name]
            .filter(Boolean)
            .join(' ')
            .trim();
          customerName = full || undefined;
        }
        await this.sendNewOrderToOwner(
          ownerEmail,
          {
            ...brand,
            orderNumber,
            total: totalStr,
            shippingLine,
            taxLine,
            taxLines,
            storeName: order.storeCtx?.name,
            customerName,
            orderAdminUrl,
            itemsHtml: items_html,
            itemsText: items_text,
          },
          locale,
        );
        return;
      }
    }
  }

  /**
   * Attachments every registered extension offers for this email. A failing
   * extension is logged and skipped; null when nothing is attached.
   */
  private async collectAttachments(
    order: OrderForEmail,
    event: OrderEmailEvent,
  ): Promise<{
    files: MailAttachment[];
    onSent: Array<() => Promise<void>>;
  } | null> {
    const files: MailAttachment[] = [];
    const onSent: Array<() => Promise<void>> = [];
    for (const ext of this.orderExtensions) {
      if (!ext.attachments) continue;
      try {
        const res = await ext.attachments(order, event);
        if (!res?.files.length) continue;
        files.push(...res.files);
        if (res.onSent) onSent.push(res.onSent);
      } catch (err) {
        this.logger.warn(
          `Order email extension attachments failed for ${order.id} (${event}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return files.length ? { files, onSent } : null;
  }

  /**
   * Item image overrides every registered extension offers (designer proof).
   * A failing extension is logged and skipped; undefined when none, so the
   * items block renders exactly as without extensions.
   */
  private async collectItemImages(
    order: OrderForEmail,
    event: OrderEmailEvent,
  ): Promise<Record<string, string> | undefined> {
    let out: Record<string, string> | undefined;
    for (const ext of this.orderExtensions) {
      if (!ext.itemImages) continue;
      try {
        const images = await ext.itemImages(order, event);
        for (const [itemId, url] of Object.entries(images ?? {})) {
          if (!url || (out && itemId in out)) continue;
          out = { ...(out ?? {}), [itemId]: url };
        }
      } catch (err) {
        this.logger.warn(
          `Order email extension itemImages failed for ${order.id} (${event}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return out;
  }

  /** Runs the extensions' onSent callbacks once the message went out. */
  private async afterAttachedSend(
    result: { sent: boolean },
    attached: { onSent: Array<() => Promise<void>> } | null,
  ): Promise<void> {
    if (!attached || !result.sent) return;
    for (const cb of attached.onSent) {
      try {
        await cb();
      } catch (err) {
        this.logger.warn(
          `Order email extension onSent failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  /**
   * Everything an order template can show, computed once from the loaded
   * order: links, the rendered items / totals / address blocks and the shared
   * `extraVars`. Used by the dispatcher and by the template preview.
   */
  private async orderTemplateContext(
    order: OrderForEmail,
    event: OrderEmailEvent,
    localeOverride?: string,
    /**
     * Per-product confirmation notes under the item lines (headless booking
     * E2); defaults to `event === 'order_confirmation'`. The preview passes
     * it explicitly because it renders every customer event through the
     * order_confirmation context.
     */
    emailNotes: boolean = event === 'order_confirmation',
  ) {
    const customerEmail = order.customer?.user?.email;
    const ownerEmail = order.storeCtx?.ownerEmail;
    const locale = localeOverride || order.storeCtx?.primaryLocale;
    const currency = order.currency;

    const storefrontBase =
      this.config.get<string>('STOREFRONT_URL') || 'http://localhost:3003';
    const dashboardBase =
      this.config.get<string>('DASHBOARD_URL') || 'http://localhost:3002';
    const publicBase =
      this.config.get<string>('PUBLIC_API_URL') || 'http://localhost:3001';

    // A store without customer accounts has no account page to link to:
    // an empty URL blanks the button, the text link, `order_url` and the
    // invoices-app `invoice_url` of every customer email.
    const orderUrl = order.storeCtx?.noCustomerAccounts
      ? ''
      : buildOrderUrl(
          order.storeCtx?.slug,
          order.id,
          storefrontBase,
          order.storeCtx?.customDomain,
        );
    const storeUrl = buildStoreUrl(
      order.storeCtx?.slug,
      storefrontBase,
      order.storeCtx?.customDomain,
    );
    const orderAdminUrl = `${dashboardBase.replace(/\/$/, '')}/creator/orders/${order.id}`;

    // The store's primary locale is the label fallback of personalization
    // values (also used by the template preview, which comes through here).
    const { items_html, items_text } = renderOrderItems(
      order.items as Parameters<typeof renderOrderItems>[0],
      currency,
      locale,
      publicBase,
      order.storeCtx?.primaryLocale,
      await this.collectItemImages(order, event),
      emailNotes ? { emailNotes: true } : undefined,
    );

    const orderNumber = order.order_number;
    const totalStr = formatMoney(Number(order.total), currency);
    // "Shipping (<method>): <amount>" — the method name is the order snapshot.
    const shippingLine = formatShippingLine(
      Number(order.shipping_cost ?? 0),
      order.shipping_method_name,
      currency,
      locale,
    );
    // Itemized under the total, one row per rate; `taxLine` is the joined
    // text for the {{tax_line}} template variable.
    const taxLines = formatTaxLines(order, currency, locale);
    const taxLine = taxLines.join('\n');

    // Identity of the shop the customer actually bought from: it selects the
    // sender and template overrides, and brands the message itself.
    // SVG logos do not render in most mail clients; use a PNG rendition.
    const logoUrl = order.storeCtx?.logoUrl
      ? absoluteUrl(await this.emailLogo(order.storeCtx.logoUrl), publicBase)
      : undefined;

    // b2b app: a company order prints the net-first layout; the net figures
    // are derived from the snapshot (nothing is stored for them, D4).
    const isCompany = order.customer_type === 'COMPANY';
    const derived = deriveNetTotals(order, currency);
    const { totals_html, totals_text } = renderOrderTotals(
      {
        subtotal: Number(order.subtotal ?? 0),
        discount: Number(order.discount_amount ?? 0),
        shipping: Number(order.shipping_cost ?? 0),
        shippingMethod: order.shipping_method_name,
        total: Number(order.total),
        taxLines,
        ...(isCompany
          ? { buyerMode: 'excl' as const, netTotal: derived.net_total }
          : {}),
      },
      currency,
      locale,
    );
    const address = renderShippingAddress(order.address, locale);
    // An order that required no shipping has no delivery address: its one
    // address is the billing address, served under its own variables.
    const shipsOrder = orderRequiresShipping(order);
    const companyBlock = renderCompanyBlock(order, locale);
    const firstName = order.customer?.first_name?.trim() || '';
    const fullName = [firstName, order.customer?.last_name?.trim()]
      .filter(Boolean)
      .join(' ');
    const discount = Number(order.discount_amount ?? 0);

    // Shared by every order template; the owner notification overrides
    // order_url with the dashboard link.
    const extraVars: Record<string, string> = {
      platform_name: await this.platformDisplayName(),
      store_url: storeUrl,
      store_logo_url: logoUrl ?? '',
      customer_name: fullName,
      customer_first_name: firstName,
      customer_email: customerEmail ?? '',
      order_date: formatOrderDate(order.created_at, locale),
      order_url: event === 'new_order_owner' ? orderAdminUrl : orderUrl,
      payment_method: formatPaymentMethod(order, locale),
      subtotal: formatMoney(Number(order.subtotal ?? 0), currency),
      discount: discount > 0 ? formatMoney(discount, currency) : '',
      shipping_cost: formatMoney(Number(order.shipping_cost ?? 0), currency),
      shipping_method: order.shipping_method_name ?? '',
      tax_line: taxLine,
      total: totalStr,
      totals_html,
      totals_text,
      shipping_address_html: shipsOrder ? address.html : '',
      shipping_address_text: shipsOrder ? address.text : '',
      billing_address_html: shipsOrder ? '' : address.html,
      billing_address_text: shipsOrder ? '' : address.text,
      // b2b app: empty strings for a person order, so templates that print
      // them render nothing.
      company_block_html: companyBlock.html,
      company_block_text: companyBlock.text,
      company_name: isCompany ? (order.company_name ?? '') : '',
      org_number: isCompany ? (order.org_number ?? '') : '',
      vat_number: isCompany ? (order.vat_number ?? '') : '',
      buyer_reference: isCompany ? (order.buyer_reference ?? '') : '',
      net_total: isCompany ? formatMoney(derived.net_total, currency) : '',
    };
    // M190: only the customer's confirmation states the terms acceptance,
    // and only for an order that has one (keys absent otherwise).
    if (event === 'order_confirmation') {
      const terms = renderTermsAcceptance(order, locale);
      if (terms.html) {
        extraVars.terms_acceptance_html = terms.html;
        extraVars.terms_acceptance_text = terms.text;
      }
    }
    // The four plain company strings are shopper-typed: the HTML body gets
    // an escaped copy (text and subject keep the raw value).
    for (const key of [
      'company_name',
      'org_number',
      'vat_number',
      'buyer_reference',
    ]) {
      extraVars[`${HTML_VAR_PREFIX}${key}`] = escapeHtml(extraVars[key]);
    }

    // App extensions (invoices app) add their own variables. They never
    // override a core variable, and a failing one is logged and skipped.
    for (const ext of this.orderExtensions) {
      if (!ext.vars) continue;
      try {
        const vars = await ext.vars(order, event, locale, { orderUrl });
        for (const [key, value] of Object.entries(vars ?? {})) {
          if (!(key in extraVars)) extraVars[key] = value;
        }
      } catch (err) {
        this.logger.warn(
          `Order email extension vars failed for ${order.id} (${event}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return {
      customerEmail,
      ownerEmail,
      locale,
      currency,
      orderUrl,
      orderAdminUrl,
      storeUrl,
      items_html,
      items_text,
      orderNumber,
      totalStr,
      shippingLine,
      taxLine,
      taxLines,
      logoUrl,
      extraVars,
    };
  }

  // ── Template preview + test send ───────────────────────────────────────────

  /**
   * Sample variables for a template: real products, prices and totals from
   * the newest order (the store's own, or any order for a platform template)
   * with a placeholder customer, so no customer data leaves in a test. With
   * no order to borrow from, a small made-up one is used.
   */
  private async sampleTemplateVars(
    event: string,
    locale: string,
    storeId?: string,
  ): Promise<Record<string, string>> {
    const platformName = await this.platformDisplayName();
    const phrases = emailPhrases(locale);
    const storefrontBase =
      this.config.get<string>('STOREFRONT_URL') || 'http://localhost:3003';
    const dashboardBase =
      this.config.get<string>('DASHBOARD_URL') || 'http://localhost:3002';
    const publicBase =
      this.config.get<string>('PUBLIC_API_URL') || 'http://localhost:3001';
    const orderEvent: OrderEmailEvent =
      event === 'new_order_owner' ? 'new_order_owner' : 'order_confirmation';

    const latest = await this.prisma.order.findFirst({
      where: { ...(storeId ? { store_id: storeId } : {}), deleted_at: null },
      orderBy: { created_at: 'desc' },
      select: { id: true },
    });
    const order = latest
      ? await loadOrderForEmail(this.prisma, latest.id, this.storeApps)
      : null;

    let vars: Record<string, string>;
    if (order) {
      const ctx = await this.orderTemplateContext(
        order,
        orderEvent,
        locale,
        event === 'order_confirmation',
      );
      vars = {
        ...ctx.extraVars,
        store_name: order.storeCtx?.name ?? platformName,
        order_number: ctx.orderNumber,
        shipping_line: ctx.shippingLine,
        items_html: ctx.items_html,
        items_text: ctx.items_text,
      };
    } else {
      const store = storeId
        ? await this.prisma.store.findUnique({
            where: { id: storeId },
            select: {
              id: true,
              name: true,
              slug: true,
              custom_domain: true,
              logo_url: true,
              currency: true,
              checkout_settings: true,
            },
          })
        : null;
      const publicHost = store
        ? await loadPublicHost(
            { prisma: this.prisma, storeApps: this.storeApps },
            store,
          )
        : null;
      const cfg = await this.prisma.platformConfig.findFirst({
        select: { default_currency: true },
      });
      const currency = store?.currency || cfg?.default_currency || 'EUR';
      const storeUrl = buildStoreUrl(
        store?.slug,
        storefrontBase,
        publicHost ?? undefined,
      );
      // order_confirmation shows where a per-product note goes (E2).
      const withNote = event === 'order_confirmation';
      const { items_html, items_text } = renderOrderItems(
        [
          {
            quantity: 2,
            unit_price: 299,
            product: {
              translations: [
                {
                  locale,
                  title: 'Sample product',
                  ...(withNote && { email_note: phrases.sampleEmailNote }),
                },
              ],
            },
          },
        ],
        currency,
        locale,
        publicBase,
        undefined,
        undefined,
        withNote ? { emailNotes: true } : undefined,
      );
      const { totals_html, totals_text } = renderOrderTotals(
        { subtotal: 598, discount: 0, shipping: 49, total: 647, taxLines: [] },
        currency,
        locale,
      );
      vars = {
        platform_name: platformName,
        store_name: store?.name ?? platformName,
        store_url: storeUrl,
        store_logo_url: store?.logo_url
          ? absoluteUrl(await this.emailLogo(store.logo_url), publicBase)
          : '',
        order_number: 'ORD-SAMPLE-0001',
        order_date: formatOrderDate(new Date(), locale),
        order_url:
          event === 'new_order_owner'
            ? `${dashboardBase.replace(/\/$/, '')}/creator/orders`
            : readStoredCheckoutSettings(store?.checkout_settings)
                  .no_customer_accounts
              ? ''
              : `${storeUrl}/account/orders`,
        payment_method: formatPaymentMethod(
          { payment_method: 'STRIPE' },
          locale,
        ),
        subtotal: formatMoney(598, currency),
        discount: '',
        shipping_cost: formatMoney(49, currency),
        shipping_method: '',
        shipping_line: `${phrases.shipping}: ${formatMoney(49, currency)}`,
        tax_line: '',
        total: formatMoney(647, currency),
        totals_html,
        totals_text,
        items_html,
        items_text,
      };
    }

    const cta = this.orderCta(
      vars.order_url,
      event === 'new_order_owner' ? 'Open order' : phrases.viewOrder,
    );
    // Invoices app: a sample never shows a real invoice or seller block, so
    // the extension variables (and their HTML overrides) are blanked.
    for (const key of INVOICE_SAMPLE_VARS) {
      delete vars[`${HTML_VAR_PREFIX}${key}`];
    }
    return {
      ...vars,
      ...Object.fromEntries(INVOICE_SAMPLE_VARS.map((key) => [key, ''])),
      // Placeholder customer: a test must never carry a real customer's data.
      customer_name: 'Anna Lindqvist',
      customer_first_name: 'Anna',
      customer_email: 'anna@example.com',
      // order_fulfilled is the email of an order without shipping: its
      // sample carries the billing address instead of a delivery address.
      shipping_address_html:
        event === 'order_fulfilled'
          ? ''
          : 'Anna Lindqvist<br />Storgatan 12<br />111 23 Stockholm',
      shipping_address_text:
        event === 'order_fulfilled'
          ? ''
          : 'Anna Lindqvist\nStorgatan 12\n111 23 Stockholm',
      billing_address_html:
        event === 'order_fulfilled'
          ? 'Anna Lindqvist<br />Storgatan 12<br />111 23 Stockholm'
          : '',
      billing_address_text:
        event === 'order_fulfilled'
          ? 'Anna Lindqvist\nStorgatan 12\n111 23 Stockholm'
          : '',
      // b2b app: the sample is a person order.
      company_block_html: '',
      company_block_text: '',
      company_name: '',
      org_number: '',
      vat_number: '',
      buyer_reference: '',
      net_total: '',
      payment_line: phrases.paid,
      order_button: cta.html,
      order_url_text: cta.text,
      tracking_number: 'SE123456789',
      tracking_url: 'https://example.com/track/SE123456789',
      reason: 'Sample reason',
      refund_amount: vars.total,
      name: 'Anna',
      login_url: `${dashboardBase.replace(/\/$/, '')}/auth/login`,
      // account_created: placeholder credentials, never a real account's.
      email: 'anna@example.com',
      password: 'Kx7mP2qRw9Tn4bVz',
      magic_url: `${dashboardBase.replace(/\/$/, '')}/auth/magic#token=sample-token`,
      expires_hours: '72',
      reset_url: `${storefrontBase.replace(/\/$/, '')}/reset-password#token=sample`,
    };
  }

  /**
   * Render a template with sample data. The editor's unsaved draft wins over
   * what is stored, so the preview shows what a save would send.
   */
  async renderTemplateSample(
    input: TemplateSampleInput,
    storeId?: string,
  ): Promise<{ subject: string; html: string; text: string; locale: string }> {
    const known = NotificationTemplatesService.EVENT_CATALOG.some(
      (e) => e.event === input.event,
    );
    if (!known) throw new BadRequestException('Unknown event');

    let locale = input.locale;
    if (!locale && storeId) {
      const cfg = await this.prisma.storeLanguageConfig.findUnique({
        where: { store_id: storeId },
        select: { primary_locale: true },
      });
      locale = cfg?.primary_locale;
    }
    locale = locale || 'en';

    const vars = await this.sampleTemplateVars(input.event, locale, storeId);
    const hasDraft =
      input.subject !== undefined ||
      input.body_html !== undefined ||
      input.body_text !== undefined;
    const rendered = hasDraft
      ? {
          subject: substitute(input.subject ?? '', vars),
          html: substitute(input.body_html ?? '', htmlVars(vars)),
          text: substitute(input.body_text ?? '', vars),
        }
      : await this.templates.render(input.event, locale, vars, storeId);

    if (!rendered || !rendered.html.trim()) {
      throw new BadRequestException({
        code: 'TEMPLATE_EMPTY',
        message: 'This template has no content in the selected language yet.',
      });
    }
    return { ...rendered, locale };
  }

  async sendTemplateTest(
    input: TemplateSampleInput,
    to: string,
    storeId?: string,
  ): Promise<{ sent: true; to: string }> {
    const rendered = await this.renderTemplateSample(input, storeId);
    if (!rendered.subject.trim()) {
      throw new BadRequestException({
        code: 'TEMPLATE_NO_SUBJECT',
        message: 'Enter a subject before sending a test.',
      });
    }
    const store = storeId
      ? await this.prisma.store.findUnique({
          where: { id: storeId },
          select: { name: true },
        })
      : null;
    const { sent } = await this.send({
      to,
      subject: `[Test] ${rendered.subject}`,
      html: rendered.html,
      text: rendered.text || undefined,
      storeId,
      event: 'test',
      // Same footer a real message gets when it leaves via the platform.
      brandFooter: storeId
        ? { storeName: store?.name, customerEmail: to, locale: rendered.locale }
        : undefined,
    });
    if (!sent) {
      throw new BadRequestException({
        code: 'TEMPLATE_TEST_FAILED',
        message:
          'The test email could not be sent. Open the email log to see the reason.',
      });
    }
    return { sent: true, to };
  }

  async renderStoreTemplateSample(userId: string, input: TemplateSampleInput) {
    const store = await this.requireIndependentStore(userId);
    return this.renderTemplateSample(input, store.id);
  }

  /**
   * A creator's test goes where their order notifications go: the store's
   * notification email, or the login email when none is set. Never to an
   * address from the request, since the content is free HTML.
   */
  async sendStoreTemplateTest(userId: string, input: TemplateSampleInput) {
    const store = await this.requireIndependentStore(userId);
    const own = await this.requireOwnStore(userId);
    const to = own.notification_email || own.loginEmail;
    return this.sendTemplateTest(input, to, store.id);
  }

  // ── Admin settings (ADMIN only; never returns the password) ─────────────────

  async getAdminSettings() {
    const cfg = await this.prisma.platformConfig.findFirst({
      select: {
        smtp_host: true,
        smtp_port: true,
        smtp_secure: true,
        smtp_user: true,
        smtp_pass: true,
        mail_from: true,
      },
    });
    const envHost = Boolean(this.config.get<string>('SMTP_HOST'));
    return {
      host: cfg?.smtp_host || null,
      port: cfg?.smtp_port ?? null,
      secure: cfg?.smtp_secure ?? false,
      user: cfg?.smtp_user || null,
      from: cfg?.mail_from || null,
      passwordSet: Boolean(cfg?.smtp_pass),
      configured: await this.isConfigured(),
      usingEnvFallback: !cfg?.smtp_host && envHost,
    };
  }

  async updateAdminSettings(dto: {
    host?: string;
    port?: number | null;
    secure?: boolean;
    user?: string;
    password?: string;
    from?: string;
  }) {
    let config = await this.prisma.platformConfig.findFirst();
    if (!config) config = await this.prisma.platformConfig.create({ data: {} });

    const data: {
      smtp_host?: string | null;
      smtp_port?: number | null;
      smtp_secure?: boolean;
      smtp_user?: string | null;
      smtp_pass?: string | null;
      mail_from?: string | null;
    } = {};
    if (dto.host !== undefined) data.smtp_host = dto.host.trim() || null;
    if (dto.port !== undefined) data.smtp_port = dto.port ?? null;
    if (dto.secure !== undefined) data.smtp_secure = dto.secure;
    if (dto.user !== undefined) data.smtp_user = dto.user.trim() || null;
    // Only overwrite the password when a non-empty value is provided. Encrypt
    // it at rest so the DB never holds the plaintext SMTP password.
    if (dto.password) data.smtp_pass = this.crypto.encrypt(dto.password);
    if (dto.from !== undefined) data.mail_from = dto.from.trim() || null;

    await this.prisma.platformConfig.update({
      where: { id: config.id },
      data,
    });
    // Drop the cached transporters so the next send picks up the change.
    this.transporters.clear();
    return this.getAdminSettings();
  }

  /** Send a test email; surfaces the real SMTP error so the admin can fix it. */
  async sendTest(to: string): Promise<{ sent: true }> {
    const resolved = await this.getTransporter();
    if (!resolved) {
      throw new BadRequestException('Email is not configured');
    }
    const platform = await this.platformDisplayName();
    try {
      await resolved.transporter.sendMail({
        from: resolved.from,
        to,
        subject: `${platform} — test email`,
        html: `<p>This is a test email from your ${escapeHtml(platform)} admin settings. SMTP is working. ✅</p>`,
        text: `This is a test email from your ${platform} admin settings. SMTP is working.`,
      });
      await this.logDelivery(
        { to, subject: `${platform} — test email`, event: 'test' },
        { status: EmailLogStatus.SENT, via: 'platform' },
      );
      return { sent: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Test email to ${to} failed: ${message}`);
      await this.logDelivery(
        { to, subject: `${platform} — test email`, event: 'test' },
        { status: EmailLogStatus.FAILED, via: 'platform', error: message },
      );
      throw new BadRequestException(`SMTP error: ${message}`);
    }
  }

  // ── Store sender (CREATOR, independent stores only) ────────────────────────

  /**
   * Resolve the caller's own store and confirm it may have its own sender.
   * Marketplace stores send through the platform, so they are refused here
   * rather than being allowed to save settings that would never be used.
   */
  private async requireIndependentStore(userId: string) {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
      select: { id: true },
    });
    const store = creator
      ? await this.prisma.store.findUnique({
          where: { creator_id: creator.id },
          select: { id: true, store_type: true },
        })
      : null;
    if (!store) {
      throw new BadRequestException({
        code: 'STORE_MAIL_NO_STORE',
        message: 'You need a store before you can configure email.',
      });
    }
    if (store.store_type !== StoreType.INDEPENDENT) {
      throw new BadRequestException({
        code: 'STORE_MAIL_MARKETPLACE_ONLY',
        message:
          'Only independent stores can send from their own address. Marketplace stores use the platform sender.',
      });
    }
    return store;
  }

  async getStoreSettings(userId: string) {
    const store = await this.requireIndependentStore(userId);
    const s = await this.prisma.storeMailSettings.findUnique({
      where: { store_id: store.id },
    });
    return {
      host: s?.smtp_host || null,
      port: s?.smtp_port ?? null,
      secure: s?.smtp_secure ?? false,
      user: s?.smtp_user || null,
      from: s?.mail_from || null,
      enabled: s?.enabled ?? false,
      // Never return the password itself — only whether one is stored.
      passwordSet: Boolean(s?.smtp_pass),
      verifiedAt: s?.verified_at ?? null,
    };
  }

  async updateStoreSettings(
    userId: string,
    dto: {
      host?: string;
      port?: number | null;
      secure?: boolean;
      user?: string;
      password?: string;
      from?: string;
      enabled?: boolean;
    },
  ) {
    const store = await this.requireIndependentStore(userId);

    const data: Record<string, unknown> = {};
    if (dto.host !== undefined) data.smtp_host = dto.host.trim() || null;
    if (dto.port !== undefined) data.smtp_port = dto.port ?? null;
    if (dto.secure !== undefined) data.smtp_secure = dto.secure;
    if (dto.user !== undefined) data.smtp_user = dto.user.trim() || null;
    if (dto.from !== undefined) data.mail_from = dto.from.trim() || null;
    if (dto.enabled !== undefined) data.enabled = dto.enabled;
    // Same rule as the platform settings: an empty password means "keep the
    // stored one", so the dashboard never has to round-trip the secret.
    if (dto.password) {
      data.smtp_pass = this.crypto.encrypt(dto.password);
      // Credentials changed — the previous successful test no longer proves
      // anything about the current config.
      data.verified_at = null;
    }

    await this.prisma.storeMailSettings.upsert({
      where: { store_id: store.id },
      create: { store_id: store.id, ...data },
      update: data,
    });

    this.transporters.clear();
    return this.getStoreSettings(userId);
  }

  /**
   * Send a test through the store's own sender. This is the only place the
   * creator sees the real SMTP error — order mail silently falls back to the
   * platform sender rather than failing, so without this a broken config
   * would go unnoticed.
   */
  async sendStoreTest(userId: string, to: string): Promise<{ sent: true }> {
    const store = await this.requireIndependentStore(userId);
    const cfg = await this.resolveStoreConfig(store.id);
    if (!cfg) {
      throw new BadRequestException({
        code: 'STORE_MAIL_NOT_CONFIGURED',
        message: 'Enter your SMTP details and enable the sender first.',
      });
    }
    try {
      await this.transporterFor(cfg).sendMail({
        from: cfg.from,
        to,
        subject: 'Test email from your store',
        html: "<p>Your store's email sender is working. ✅</p>",
        text: "Your store's email sender is working.",
      });
      await this.prisma.storeMailSettings.update({
        where: { store_id: store.id },
        data: { verified_at: new Date() },
      });
      await this.logDelivery(
        {
          to,
          subject: 'Test email from your store',
          event: 'test',
          storeId: store.id,
        },
        { status: EmailLogStatus.SENT, via: 'store', host: cfg.host },
      );
      return { sent: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Store ${store.id} test email to ${to} failed: ${message}`,
      );
      await this.logDelivery(
        {
          to,
          subject: 'Test email from your store',
          event: 'test',
          storeId: store.id,
        },
        {
          status: EmailLogStatus.FAILED,
          via: 'store',
          host: cfg.host,
          error: message,
        },
      );
      throw new BadRequestException(`SMTP error: ${message}`);
    }
  }

  // ── Store notifications + log (CREATOR, every store type) ──────────────────

  /** The caller's own store; no store id is ever accepted from the client. */
  private async requireOwnStore(userId: string) {
    const creator = await this.prisma.creator.findUnique({
      where: { user_id: userId },
      select: { id: true, user: { select: { email: true } } },
    });
    const store = creator
      ? await this.prisma.store.findUnique({
          where: { creator_id: creator.id },
          select: { id: true, notification_email: true },
        })
      : null;
    if (!creator || !store) {
      throw new BadRequestException({
        code: 'STORE_MAIL_NO_STORE',
        message: 'You need a store before you can configure email.',
      });
    }
    return { ...store, loginEmail: creator.user.email };
  }

  async listStoreLogs(
    userId: string,
    query: { page?: string; limit?: string; status?: string; q?: string },
  ) {
    const store = await this.requireOwnStore(userId);
    return this.listLogs(query, store.id);
  }

  async getStoreNotifications(userId: string) {
    const store = await this.requireOwnStore(userId);
    return {
      notification_email: store.notification_email || null,
      login_email: store.loginEmail,
      // The address order notifications actually go to right now.
      effective_email: store.notification_email || store.loginEmail,
    };
  }

  async updateStoreNotifications(
    userId: string,
    dto: { notification_email?: string },
  ) {
    const store = await this.requireOwnStore(userId);
    if (dto.notification_email !== undefined) {
      await this.prisma.store.update({
        where: { id: store.id },
        data: {
          notification_email:
            dto.notification_email.trim().toLowerCase() || null,
        },
      });
    }
    return this.getStoreNotifications(userId);
  }
}
