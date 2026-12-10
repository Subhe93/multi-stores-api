import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { languageOf } from '../apply/apply.constants';
import { SupplierConnectionService } from '../connection/supplier-connection.service';
import { ConnectorRegistry } from '../connectors/connector-registry';
import type { UpdateTextSettingsDto } from '../dto/translation.dto';
import {
  ACTIVE_RUN_STATUSES,
  RUN_MODE_APPLY,
  type TextSettingsErrorCode,
} from '../supplier-sync.constants';
import { resolveConfig } from '../supplier-sync.views';
import { REPORT_KEY_TEXT } from './translate.constants';
import {
  DEFAULT_TEXT_SETTINGS,
  resolveTextSettings,
  type TextSettings,
  type TextSettingsView,
} from './translate.types';

// Owner route of phase 8, branch (a) (plans/namez-business/PHASE8-DESIGN.md,
// sections 2 and 11, branch (a) subset): the supplier-text setting of the
// connection, stored in SupplierConnection.config.translation.
//
//   enabled       off by default: stage B behaves exactly as in phase 2;
//   source_lang   the fallback language ('en-GB');
//   target_lang   the supplier language whose text is written ('sv-SE');
//                 it must be the store's primary language;
//   untranslated  'source_draft' (default) or 'skip'.
//
// Switching it on also makes the connection read both languages
// (`source_langs = [source, target]`, the source first, as the fetch's
// first-language checks expect): the setting only works when every run reads
// the target language. Switching it off leaves `source_langs` as it is.
//
// Every run executes from the snapshot taken when it was queued (R3), so a
// save is refused while a run of the connection is queued or running. No
// answer holds a credential, a cost or supplier text.

/** Read of the connection the route needs (no credential column). */
const TEXT_CONNECTION_SELECT = {
  id: true,
  connector_key: true,
  config: true,
  updated_at: true,
} as const;

/** Run kinds whose report may carry the text block. */
const TEXT_REPORT_KINDS = ['IMPORT', 'CATALOG'];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const countOf = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;

@Injectable()
export class SupplierTextSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connection: SupplierConnectionService,
    private readonly connectors: ConnectorRegistry,
  ) {}

  private invalid(field: string): BadRequestException {
    return new BadRequestException({
      code: 'SUPPLIER_TRANSLATION_LANG_INVALID' satisfies TextSettingsErrorCode,
      // The field name only, never the value sent.
      message: `Invalid supplier text setting: ${field}`,
      field,
    });
  }

  private async primaryLocale(storeId: string): Promise<string | null> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { language_config: { select: { primary_locale: true } } },
    });
    return store?.language_config?.primary_locale ?? null;
  }

  private async row(storeId: string) {
    return this.prisma.supplierConnection.findFirst({
      where: { store_id: storeId },
      orderBy: { created_at: 'asc' },
      select: TEXT_CONNECTION_SELECT,
    });
  }

  /**
   * Counts of the text block of the newest finished apply (IMPORT or
   * CATALOG); null when that run wrote without the setting.
   */
  private async last(connectionId: string): Promise<TextSettingsView['last']> {
    const run = await this.prisma.supplierSyncRun.findFirst({
      where: {
        connection_id: connectionId,
        mode: RUN_MODE_APPLY,
        kind: { in: TEXT_REPORT_KINDS },
        status: { notIn: ACTIVE_RUN_STATUSES },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { report: true },
    });
    const text = isObject(run?.report) ? run.report[REPORT_KEY_TEXT] : null;
    const models = isObject(text) ? text.models : null;
    if (!isObject(models)) return null;
    return {
      complete: countOf(models.complete),
      held: countOf(models.held),
      untranslated: countOf(models.untranslated),
    };
  }

  private view(
    settings: TextSettings,
    sourceLangs: string[],
    primary: string | null,
    last: TextSettingsView['last'],
  ): TextSettingsView {
    return {
      settings,
      source_langs: sourceLangs,
      primary_locale: primary ?? '',
      last,
    };
  }

  // -- GET /translation --------------------------------------------------------

  async get(storeId: string): Promise<TextSettingsView> {
    await this.connection.assertIndependent(storeId);
    const [row, primary] = await Promise.all([
      this.row(storeId),
      this.primaryLocale(storeId),
    ]);
    const connector = row ? this.connectors.find(row.connector_key) : null;
    if (!row || !connector) {
      return this.view({ ...DEFAULT_TEXT_SETTINGS }, [], primary, null);
    }
    const config = resolveConfig(row.config, connector.capabilities());
    return this.view(
      resolveTextSettings(row.config),
      [...config.source_langs],
      primary,
      await this.last(row.id),
    );
  }

  // -- PUT /translation --------------------------------------------------------

  async update(
    userId: string,
    storeId: string,
    dto: UpdateTextSettingsDto,
  ): Promise<TextSettingsView> {
    await this.connection.assertIndependent(storeId);
    const [row, primary] = await Promise.all([
      this.row(storeId),
      this.primaryLocale(storeId),
    ]);
    const connector = row ? this.connectors.find(row.connector_key) : null;
    if (!row || !connector) {
      throw new ConflictException({
        code: 'SUPPLIER_NOT_VERIFIED',
        message: 'Verify the supplier connection first',
      });
    }
    const caps = connector.capabilities();
    const active = await this.prisma.supplierSyncRun.count({
      where: { connection_id: row.id, status: { in: ACTIVE_RUN_STATUSES } },
    });
    if (active > 0) {
      throw new ConflictException({
        code: 'SUPPLIER_RUN_ACTIVE' satisfies TextSettingsErrorCode,
        message:
          'A run of this connection is queued or running; change the setting when it has ended',
      });
    }

    const current = resolveTextSettings(row.config);
    const next: TextSettings = {
      enabled: dto.enabled ?? current.enabled,
      mode: 'supplier_first',
      source_lang: dto.source_lang?.trim() || current.source_lang,
      target_lang: dto.target_lang?.trim() || current.target_lang,
      untranslated: dto.untranslated ?? current.untranslated,
    };
    if (!caps.languages.includes(next.source_lang)) {
      throw this.invalid('source_lang');
    }
    if (
      !caps.languages.includes(next.target_lang) ||
      next.target_lang === next.source_lang
    ) {
      throw this.invalid('target_lang');
    }
    // The text is written into the store's own language fields: the target
    // must be that language (a later secondary-language writer is another
    // phase, PHASE8-DESIGN 15).
    if (
      next.enabled &&
      (primary === null || languageOf(next.target_lang) !== languageOf(primary))
    ) {
      throw this.invalid('target_lang');
    }

    const stored = isObject(row.config) ? row.config : {};
    const config = resolveConfig(stored, caps);
    const sourceLangs = next.enabled
      ? [next.source_lang, next.target_lang]
      : [...config.source_langs];
    const nextConfig: Record<string, unknown> = {
      ...stored,
      source_langs: sourceLangs,
      translation: { ...next },
    };
    // One conditional update: nobody else changed the row since it was read,
    // and no save / verify lease is held.
    const now = new Date();
    const written = await this.prisma.supplierConnection.updateMany({
      where: {
        id: row.id,
        updated_at: row.updated_at,
        OR: [{ lock_until: null }, { lock_until: { lt: now } }],
      },
      data: {
        config: nextConfig as Prisma.InputJsonValue,
        updated_by: userId,
      },
    });
    if (written.count !== 1) {
      throw new ConflictException({
        code: 'SUPPLIER_BUSY',
        message:
          'Another change or a sync run is in progress. Try again in a moment.',
      });
    }
    return this.view(
      resolveTextSettings(nextConfig),
      resolveConfig(nextConfig, caps).source_langs,
      primary,
      await this.last(row.id),
    );
  }
}
