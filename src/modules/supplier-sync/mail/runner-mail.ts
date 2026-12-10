import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { CryptoService } from '../../../common/crypto/crypto.service';
import type { PrismaService } from '../../../prisma/prisma.service';
import { MailService } from '../../mail/mail.service';
import { NotificationTemplatesService } from '../../notification-templates/notification-templates.service';
import { renderSyncMail } from './sync-mail.templates';
import {
  SyncMailPort,
  type SyncMailDelivery,
  type SyncMailSendResult,
} from './sync-mail.types';

/** Delivery-log event of the failure mail. */
export const SYNC_MAIL_EVENT = 'supplier_sync_failure';

/** The part of MailService the port uses (a fake in specs). */
export interface PlatformMailSender {
  send(opts: {
    to: string;
    subject: string;
    html: string;
    text?: string;
    storeId?: string;
    event?: string;
    platformSenderOnly?: boolean;
  }): Promise<{ sent: boolean }>;
}

/**
 * The runner's mail port (PHASE4-DESIGN 7.2): renders the failure mail and
 * sends it through the PLATFORM sender only (`platformSenderOnly: true`).
 * The store's own SMTP and the Zoho app are never used: the runner does not
 * load those apps and never decrypts a store's mail password. `storeId` is
 * passed so the delivery log is tagged with the store.
 */
export class RunnerSyncMailPort extends SyncMailPort {
  private readonly logger = new Logger(RunnerSyncMailPort.name);

  constructor(private readonly mail: PlatformMailSender) {
    super();
  }

  async send(delivery: SyncMailDelivery): Promise<SyncMailSendResult> {
    const message = renderSyncMail(
      delivery.content,
      delivery.recipient,
      delivery.recipient === 'admin' ? delivery.store_id : null,
    );
    let sent = 0;
    let failed = 0;
    for (const to of delivery.to) {
      try {
        const res = await this.mail.send({
          to,
          subject: message.subject,
          html: message.html,
          text: message.text,
          storeId: delivery.store_id,
          event: SYNC_MAIL_EVENT,
          platformSenderOnly: true,
        });
        if (res.sent) sent += 1;
        else failed += 1;
      } catch (e) {
        failed += 1;
        this.logger.warn(
          `Failure mail not sent (${e instanceof Error ? e.name : 'Error'})`,
        );
      }
    }
    if (sent > 0) return 'sent';
    return failed > 0 ? 'failed' : 'skipped';
  }
}

/**
 * Builds the platform MailService by hand for the runner process (the way
 * listing-index.runner.ts builds the index service): MailModule and its
 * controllers are not loaded, and the two optional dependencies (store
 * apps, public storage) are left out. MailService has no lifecycle hook and
 * starts no timer; its daily prune of old delivery-log rows runs inside
 * `send` as in the API processes.
 *
 * Runner module provider:
 *   { provide: SyncMailPort, useFactory: buildRunnerMailPort,
 *     inject: [ConfigService, PrismaService, CryptoService] }
 */
export function buildRunnerMailPort(
  config: ConfigService,
  prisma: PrismaService,
  crypto: CryptoService,
): SyncMailPort {
  const mail = new MailService(
    config,
    prisma,
    crypto,
    new NotificationTemplatesService(prisma),
  );
  return new RunnerSyncMailPort(mail);
}
