import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma, StoreType } from '@prisma/client';
import { CryptoService } from '../../../common/crypto/crypto.service';
import type { RequestUser } from '../../../common/decorators';
import { PrismaService } from '../../../prisma/prisma.service';
import { ReauthService } from '../../security/reauth.service';
import type { RequestMeta } from '../../security/request-meta';
import { SecurityAuditService } from '../../security/security-audit.service';
import {
  ConnectorRegistry,
  defaultSupplierHttpFactory,
  SUPPLIER_HTTP_FACTORY,
  type SupplierHttpFactory,
} from '../connectors/connector-registry';
import { canonicalJson } from '../connectors/normalize.util';
import type { SupplierConnector } from '../connectors/supplier-connector';
import type {
  ConnectionConfigDto,
  SaveConnectionDto,
} from '../dto/connection.dto';
import {
  ACTIVE_RUN_STATUSES,
  CONNECTION_LEASE_MS,
  FETCH_MODES,
  PRICE_BASES,
  PRICE_TIERS,
  RUNNER_SEEN_WINDOW_MS,
  SYNC_JOB_NAME,
  SYNC_PROCESS_SEEN_WINDOW_MS,
  VERIFY_COOLDOWN_MS,
  type ConnectionConfig,
} from '../supplier-sync.constants';
import {
  CONNECTION_VIEW_SELECT,
  resolveConfig,
  RUN_VIEW_SELECT,
  toConnectionView,
  toConnectorView,
  toRunView,
  type ConnectionRow,
  type ConnectionView,
  type ConnectorView,
  type RunView,
} from '../supplier-sync.views';
import {
  maskUser,
  packCredentials,
  unpackCredentials,
} from './credentials.util';

export interface SupplierOverview {
  connectors: ConnectorView[];
  connection: ConnectionView | null;
  /** Last heartbeat of a run of this connection (a hand-started runner too). */
  runner: { last_seen_at: Date | null; seen_recently: boolean };
  /**
   * The beacon of the sync process in loop mode (one row per instance in the
   * platform's worker status table). Not per store: it says whether queued
   * runs are picked up at all.
   */
  sync_process: { last_seen_at: Date | null; seen_recently: boolean };
  active_run: RunView | null;
  last_finished_run: RunView | null;
}

interface ReauthFields {
  current_password?: string;
  totp_code?: string;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * The supplier connection of a store: encrypted write-only login, settings
 * and "Verify" (design 3.4). The login is never returned and never logged;
 * answers carry only "saved", a masked user name and the last verified time.
 *
 * This service does no work at load. Verify is the ONE supplier call the API
 * process makes: a single small login call (64 KB cap, 20 s timeout) to the
 * host of the connection's environment.
 */
@Injectable()
export class SupplierConnectionService {
  private readonly httpFactory: SupplierHttpFactory;

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly reauth: ReauthService,
    private readonly audit: SecurityAuditService,
    private readonly connectors: ConnectorRegistry,
    @Optional()
    @Inject(SUPPLIER_HTTP_FACTORY)
    httpFactory?: SupplierHttpFactory,
  ) {
    this.httpFactory = httpFactory ?? defaultSupplierHttpFactory;
  }

  // -- Guards ----------------------------------------------------------------

  /** The registry already refuses the app elsewhere; this is the second lock. */
  async assertIndependent(storeId: string): Promise<void> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { store_type: true },
    });
    if (!store || store.store_type !== StoreType.INDEPENDENT) {
      throw new ForbiddenException({
        code: 'SUPPLIER_SYNC_INDEPENDENT_ONLY',
        message: 'Supplier sync is available to independent stores only',
      });
    }
  }

  private connectorOrThrow(key: string): SupplierConnector {
    const connector = this.connectors.find(key);
    if (!connector) {
      throw new BadRequestException({
        code: 'SUPPLIER_CONNECTOR_UNKNOWN',
        message: 'Unknown supplier connector',
      });
    }
    return connector;
  }

  /** The store's connection row (phase 1: one connector, so at most one). */
  async findRow(storeId: string): Promise<ConnectionRow | null> {
    return this.prisma.supplierConnection.findFirst({
      where: { store_id: storeId },
      orderBy: { created_at: 'asc' },
      select: CONNECTION_VIEW_SELECT,
    });
  }

  private view(row: ConnectionRow): ConnectionView {
    const connector = this.connectorOrThrow(row.connector_key);
    return toConnectionView(row, connector.capabilities());
  }

  private busy(): ConflictException {
    return new ConflictException({
      code: 'SUPPLIER_BUSY',
      message:
        'Another change or a sync run is in progress. Try again in a moment.',
    });
  }

  /**
   * Runs `fn` while holding the row's lease (one conditional update; the
   * lease expires on its own after 60 s).
   */
  private async withLease<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const now = new Date();
    const until = new Date(now.getTime() + CONNECTION_LEASE_MS);
    const taken = await this.prisma.supplierConnection.updateMany({
      where: {
        id,
        OR: [{ lock_until: null }, { lock_until: { lt: now } }],
      },
      data: { lock_until: until },
    });
    if (taken.count !== 1) throw this.busy();
    try {
      return await fn();
    } finally {
      // Only our own lease: a holder that overran must not clear the lease
      // the next holder took meanwhile.
      await this.prisma.supplierConnection
        .updateMany({
          where: { id, lock_until: until },
          data: { lock_until: null },
        })
        .catch(() => undefined);
    }
  }

  /** The config after merging a request into the stored one, validated. */
  private mergeConfig(
    connector: SupplierConnector,
    stored: unknown,
    patch: ConnectionConfigDto | undefined,
  ): ConnectionConfig {
    const caps = connector.capabilities();
    const invalid = (field: string) =>
      new BadRequestException({
        code: 'SUPPLIER_CONFIG_INVALID',
        // The field name only, never the value sent.
        message: `Invalid supplier setting: ${field}`,
        field,
      });
    const outside = (value: string | undefined, list: readonly string[]) =>
      value !== undefined && !list.includes(value);
    if (outside(patch?.environment, caps.environments)) {
      throw invalid('environment');
    }
    if (outside(patch?.brand, caps.brands)) throw invalid('brand');
    if (outside(patch?.price_base, PRICE_BASES)) throw invalid('price_base');
    if (outside(patch?.price_tier, PRICE_TIERS)) throw invalid('price_tier');
    if (outside(patch?.fetch_mode, FETCH_MODES)) throw invalid('fetch_mode');
    if (
      patch?.warehouses !== undefined &&
      (new Set(patch.warehouses).size !== patch.warehouses.length ||
        patch.warehouses.some((w) => !caps.warehouses.includes(w)))
    ) {
      throw invalid('warehouses');
    }
    if (
      patch?.detail_batch !== undefined &&
      patch.detail_batch > caps.detailBatchSize
    ) {
      throw invalid('detail_batch');
    }
    if (
      patch?.source_langs !== undefined &&
      (new Set(patch.source_langs).size !== patch.source_langs.length ||
        patch.source_langs.some((l) => !caps.languages.includes(l)))
    ) {
      throw invalid('source_langs');
    }
    const base = resolveConfig(stored, caps);
    // Resolved once more, so the stored value is always one of the lists.
    return resolveConfig(
      {
        ...base,
        ...Object.fromEntries(
          Object.entries(patch ?? {}).filter(([, v]) => v !== undefined),
        ),
      },
      caps,
    );
  }

  /** A change that needs the row to be quiet: no queued or running run. */
  private async assertNoActiveRun(connectionId: string): Promise<void> {
    const active = await this.prisma.supplierSyncRun.count({
      where: {
        connection_id: connectionId,
        status: { in: ACTIVE_RUN_STATUSES },
      },
    });
    if (active > 0) throw this.busy();
  }

  /** When the sync process last ticked (any instance); one small read. */
  private async syncProcess(): Promise<SupplierOverview['sync_process']> {
    const tick = await this.prisma.opsJobTick.aggregate({
      where: { job: SYNC_JOB_NAME },
      _max: { ticked_at: true },
    });
    const at = tick._max.ticked_at ?? null;
    return {
      last_seen_at: at,
      seen_recently:
        at !== null && Date.now() - at.getTime() < SYNC_PROCESS_SEEN_WINDOW_MS,
    };
  }

  /**
   * The platform category of the import must exist and be active when it is
   * chosen (an apply checks it again before it is queued).
   */
  private async assertPlatformCategory(id: string): Promise<void> {
    const category = await this.prisma.category.findUnique({
      where: { id },
      select: { is_active: true },
    });
    if (!category?.is_active) {
      throw new BadRequestException({
        code: 'SUPPLIER_CONFIG_INVALID',
        message: 'Invalid supplier setting: platform_category_id',
        field: 'platform_category_id',
      });
    }
  }

  // -- Routes ----------------------------------------------------------------

  async overview(storeId: string): Promise<SupplierOverview> {
    await this.assertIndependent(storeId);
    const connectors = this.connectors.all().map(toConnectorView);
    const row = await this.findRow(storeId);
    if (!row) {
      return {
        connectors,
        connection: null,
        runner: { last_seen_at: null, seen_recently: false },
        sync_process: await this.syncProcess(),
        active_run: null,
        last_finished_run: null,
      };
    }
    const [active, finished, beat, syncProcess] = await Promise.all([
      this.prisma.supplierSyncRun.findFirst({
        where: { connection_id: row.id, status: { in: ACTIVE_RUN_STATUSES } },
        orderBy: { created_at: 'desc' },
        select: RUN_VIEW_SELECT,
      }),
      this.prisma.supplierSyncRun.findFirst({
        where: {
          connection_id: row.id,
          status: { notIn: ACTIVE_RUN_STATUSES },
        },
        orderBy: { created_at: 'desc' },
        select: RUN_VIEW_SELECT,
      }),
      this.prisma.supplierSyncRun.aggregate({
        where: { connection_id: row.id },
        _max: { heartbeat_at: true },
      }),
      this.syncProcess(),
    ]);
    const lastSeen = beat._max.heartbeat_at ?? null;
    return {
      connectors,
      connection: this.view(row),
      runner: {
        last_seen_at: lastSeen,
        seen_recently:
          lastSeen !== null &&
          Date.now() - lastSeen.getTime() < RUNNER_SEEN_WINDOW_MS,
      },
      sync_process: syncProcess,
      active_run: active ? toRunView(active) : null,
      last_finished_run: finished ? toRunView(finished) : null,
    };
  }

  /**
   * Saves the login (step-up first) and / or the settings. A settings-only
   * save needs no step-up.
   */
  async save(
    user: RequestUser,
    storeId: string,
    dto: SaveConnectionDto,
    meta?: RequestMeta,
  ): Promise<ConnectionView> {
    // Cheap checks first, so a wrong form does not consume a 2FA code.
    await this.assertIndependent(storeId);
    const connector = this.connectorOrThrow(dto.connector_key);
    const hasUser = dto.username !== undefined;
    const hasPass = dto.password !== undefined;
    if (hasUser !== hasPass) {
      throw new BadRequestException({
        code: 'SUPPLIER_CREDENTIALS_INCOMPLETE',
        message: 'Send the user name and the password together',
      });
    }
    const withCredentials = hasUser && hasPass;
    if (
      withCredentials &&
      (CONTROL_CHARS.test(dto.username!) || dto.username!.trim() === '')
    ) {
      throw new BadRequestException({
        code: 'SUPPLIER_CREDENTIALS_INVALID',
        message: 'The user name holds characters that are not allowed',
      });
    }
    // The password travels in a form body: a line break or another control
    // character in it is refused here, with a clear answer, instead of at
    // the first login.
    if (withCredentials && CONTROL_CHARS.test(dto.password!)) {
      throw new BadRequestException({
        code: 'SUPPLIER_CREDENTIALS_INVALID',
        message: 'The password holds characters that are not allowed',
      });
    }
    const existing = await this.prisma.supplierConnection.findUnique({
      where: {
        store_id_connector_key: {
          store_id: storeId,
          connector_key: connector.key,
        },
      },
      select: CONNECTION_VIEW_SELECT,
    });
    const caps = connector.capabilities();
    const config = this.mergeConfig(connector, existing?.config, dto.config);
    // The login is checked against ONE environment: after a switch between
    // the test system and the real one it has to be verified again.
    const environmentChanged =
      !!existing &&
      resolveConfig(existing.config, caps).environment !== config.environment;
    if (!withCredentials && !existing && !dto.config) {
      throw new BadRequestException({
        code: 'SUPPLIER_CREDENTIALS_INCOMPLETE',
        message: 'Send the user name and the password together',
      });
    }
    // Any setting counts: a run resumed after a crash reads the stored
    // config again, and one ledger pass must not mix two brands, price
    // bases or outlet choices.
    const configChanged =
      !!existing &&
      canonicalJson(resolveConfig(existing.config, caps)) !==
        canonicalJson(config);
    if (existing && (withCredentials || configChanged)) {
      // The login and the settings of a queued or running run must not
      // change under it. The two import settings (platform category, write
      // pause) are part of the config, so they are refused here as well.
      await this.assertNoActiveRun(existing.id);
    }
    // A newly chosen platform category is checked; a stored one is not
    // checked again on every unrelated save.
    const chosenCategory = config.platform_category_id ?? null;
    if (
      chosenCategory !== null &&
      chosenCategory !==
        (existing
          ? (resolveConfig(existing.config, caps).platform_category_id ?? null)
          : null)
    ) {
      await this.assertPlatformCategory(chosenCategory);
    }

    if (withCredentials) {
      await this.reauth.verify(
        user.id,
        { current_password: dto.current_password, totp_code: dto.totp_code },
        {
          purpose: 'supplier_sync.credentials.updated',
          require2fa: false,
          meta,
        },
      );
    }

    const now = new Date();
    const credentialData = withCredentials
      ? {
          credentials_enc: packCredentials(this.crypto, {
            username: dto.username!.trim(),
            password: dto.password!,
          }),
          credentials_hint: maskUser(dto.username!.trim()),
          credentials_set_at: now,
          status: 'UNVERIFIED',
          last_verified_at: null,
          last_error_code: null,
          verify_info: Prisma.DbNull,
        }
      : environmentChanged && existing?.credentials_set_at
        ? {
            status: 'UNVERIFIED',
            last_verified_at: null,
            last_error_code: null,
            verify_info: Prisma.DbNull,
          }
        : {};
    const configJson = config as unknown as Prisma.InputJsonValue;

    let row: ConnectionRow;
    if (!existing) {
      // First save: no row to lease; the unique key settles a race.
      try {
        row = await this.prisma.supplierConnection.create({
          data: {
            store_id: storeId,
            connector_key: connector.key,
            config: configJson,
            created_by: user.id,
            updated_by: user.id,
            ...credentialData,
          },
          select: CONNECTION_VIEW_SELECT,
        });
      } catch (e) {
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === 'P2002'
        ) {
          throw this.busy();
        }
        throw e;
      }
    } else {
      row = await this.withLease(existing.id, async () => {
        if (environmentChanged) {
          // The ledger was filled from the other system (the test system's
          // data may be stale). None of its rows counts as current until a
          // run of the new environment sees it again. missing_count is left
          // alone: the supplier did not drop anything.
          const stale = { connection_id: existing.id, state: 'ACTIVE' };
          const data = { state: 'MISSING' };
          await this.prisma.supplierModel.updateMany({ where: stale, data });
          await this.prisma.supplierVariant.updateMany({ where: stale, data });
          await this.prisma.supplierCategoryMap.updateMany({
            where: stale,
            data,
          });
        }
        return this.prisma.supplierConnection.update({
          where: { id: existing.id },
          data: { config: configJson, updated_by: user.id, ...credentialData },
          select: CONNECTION_VIEW_SELECT,
        });
      });
    }

    if (withCredentials) {
      await this.audit.record({
        actor: { id: user.id, email: user.email, role: user.role },
        action: 'supplier_sync.credentials.updated',
        targetType: 'store',
        targetId: storeId,
        targetLabel: connector.key,
        // Field names only.
        fields: ['username', 'password'],
        meta,
      });
    }
    return this.view(row);
  }

  /** One login call to the supplier; the outcome is in the answer's status. */
  async verify(storeId: string): Promise<ConnectionView> {
    await this.assertIndependent(storeId);
    const row = await this.findRow(storeId);
    if (!row || row.credentials_set_at === null) {
      throw new NotFoundException({
        code: 'SUPPLIER_NO_CREDENTIALS',
        message: 'No supplier login is saved',
      });
    }
    const connector = this.connectorOrThrow(row.connector_key);
    // Each Verify is a real login at the supplier, and repeated failed
    // logins can lock the account there. A login the supplier rejected is
    // never sent again: the owner has to save the login first.
    if (row.status === 'NEEDS_RECONNECT') {
      throw new ConflictException({
        code: 'SUPPLIER_NEEDS_RECONNECT',
        message:
          'The supplier rejected the saved login. Save the login again before verifying.',
      });
    }
    // And the same saved login is not checked more often than every 30 s
    // (a login saved after the last check may be verified at once; "after"
    // includes the same millisecond, hence the strict comparison).
    if (
      row.last_check_at !== null &&
      row.last_check_at.getTime() > row.credentials_set_at.getTime() &&
      Date.now() - row.last_check_at.getTime() < VERIFY_COOLDOWN_MS
    ) {
      throw new HttpException(
        {
          code: 'SUPPLIER_VERIFY_COOLDOWN',
          message: 'The login was checked a moment ago. Try again shortly.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    // Two tokens at once may not be allowed: never verify while a run is
    // queued or running (a queued run can be claimed at any moment).
    await this.assertNoActiveRun(row.id);
    const { environment } = resolveConfig(row.config, connector.capabilities());

    const updated = await this.withLease(row.id, async () => {
      // One of the two code paths that read the encrypted column.
      const secret = await this.prisma.supplierConnection.findUnique({
        where: { id: row.id },
        select: { credentials_enc: true },
      });
      const creds = unpackCredentials(this.crypto, secret?.credentials_enc);
      if (!creds) {
        throw new NotFoundException({
          code: 'SUPPLIER_NO_CREDENTIALS',
          message: 'No supplier login is saved',
        });
      }
      const result = await connector.verify(
        creds,
        this.httpFactory(connector, environment),
        environment,
      );
      const now = new Date();
      const data: Prisma.SupplierConnectionUpdateInput = { last_check_at: now };
      if (result.ok) {
        data.status = 'ACTIVE';
        data.last_verified_at = now;
        data.last_error_code = null;
        data.verify_info = {
          environment,
          token_ttl_s: result.tokenTtlSeconds ?? null,
        };
      } else {
        data.last_error_code = result.code ?? 'SUPPLIER_UNAVAILABLE';
        // Only a rejected login changes the status; anything else (network,
        // timeout, TLS) leaves it as it was.
        if (result.code === 'SUPPLIER_AUTH_REJECTED') {
          data.status = 'NEEDS_RECONNECT';
        }
      }
      return this.prisma.supplierConnection.update({
        where: { id: row.id },
        data,
        select: CONNECTION_VIEW_SELECT,
      });
    });
    return this.view(updated);
  }

  /** Removes the login (step-up). The ledger and the run history stay. */
  async removeCredentials(
    user: RequestUser,
    storeId: string,
    input: ReauthFields,
    meta?: RequestMeta,
  ): Promise<ConnectionView> {
    await this.assertIndependent(storeId);
    const row = await this.findRow(storeId);
    if (!row) {
      throw new NotFoundException({
        code: 'SUPPLIER_NO_CREDENTIALS',
        message: 'No supplier login is saved',
      });
    }
    await this.reauth.verify(
      user.id,
      { current_password: input.current_password, totp_code: input.totp_code },
      { purpose: 'supplier_sync.credentials.removed', require2fa: false, meta },
    );
    const now = new Date();
    const updated = await this.withLease(row.id, async () => {
      // Removing a login is always possible: a queued run is cancelled and
      // a running one is asked to stop.
      await this.prisma.supplierSyncRun.updateMany({
        where: { connection_id: row.id, status: 'QUEUED' },
        data: {
          status: 'CANCELLED',
          cancel_requested_at: now,
          finished_at: now,
        },
      });
      await this.prisma.supplierSyncRun.updateMany({
        where: {
          connection_id: row.id,
          status: 'RUNNING',
          cancel_requested_at: null,
        },
        data: { cancel_requested_at: now },
      });
      return this.prisma.supplierConnection.update({
        where: { id: row.id },
        data: {
          credentials_enc: null,
          credentials_hint: null,
          credentials_set_at: null,
          status: 'DISABLED',
          last_verified_at: null,
          last_error_code: null,
          verify_info: Prisma.DbNull,
          updated_by: user.id,
        },
        select: CONNECTION_VIEW_SELECT,
      });
    });
    await this.audit.record({
      actor: { id: user.id, email: user.email, role: user.role },
      action: 'supplier_sync.credentials.removed',
      targetType: 'store',
      targetId: storeId,
      targetLabel: row.connector_key,
      fields: ['username', 'password'],
      meta,
    });
    return this.view(updated);
  }
}
