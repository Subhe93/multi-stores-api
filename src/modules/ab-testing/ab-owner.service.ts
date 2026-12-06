import { Injectable } from '@nestjs/common';
import { ReauthService } from '../security/reauth.service';
import type { RequestMeta } from '../security/request-meta';
import { AbExperimentsService } from './ab-experiments.service';
import { abErrors } from './ab-testing.constants';
import type {
  AbActor,
  AbConfirmPurpose,
  AbExperimentDetail,
  AbOwnerScope,
} from './ab-testing.types';
import type {
  AbProductPickerQueryDto,
  OwnerCreateAbExperimentDto,
  OwnerUpdateAbExperimentDto,
} from './dto/experiment.dto';

/** The step-up fields of an owner body (ReauthDto without the admin grant). */
export interface AbOwnerConfirmInput {
  current_password?: string;
  totp_code?: string;
}

/** What the app must be for an owner call, besides available. */
type AppNeed = 'available' | 'enabled';

const CONFIRM_PURPOSE: Record<AbConfirmPurpose, string> = {
  js: 'ab_experiment.code_saved',
  start: 'ab_experiment.started',
};

/**
 * Authoring of A/B experiments by the owner of an INDEPENDENT store (M181b).
 * It holds no experiment logic: every method checks what the owner may do,
 * then calls the same AbExperimentsService method the admin path uses with
 * an `AbOwnerScope`, so validation, size caps, status rules, the one running
 * experiment per product, code warnings and audit entries are one code path.
 *
 * Gates, in this order:
 *  1. the app is AVAILABLE for the store (admin)  -> 403 STORE_APP_NOT_AVAILABLE
 *  2. the store is INDEPENDENT                    -> 403 AB_OWNER_INDEPENDENT_ONLY
 *  3. the app is ENABLED (owner), for every call that authors or activates
 *                                                 -> 409 AB_APP_NOT_ENABLED
 * Pause and delete need only 1 + 2: they take things off the storefront and
 * must work while the owner has the app switched off (so does Stop, which
 * stays on AbExperimentsService.ownerEnd for every store type).
 *
 * Step-up: saving new JS and starting an experiment ask for the owner's
 * password (plus a 2FA code when the account has 2FA on) through the shared
 * ReauthService, like the other sensitive owner changes (payment keys,
 * external site URL). It runs after every other check passed, so a form
 * mistake never costs a password attempt.
 */
@Injectable()
export class AbOwnerService {
  constructor(
    private readonly experiments: AbExperimentsService,
    private readonly reauth: ReauthService,
  ) {}

  private async scope(
    actor: AbActor,
    need: AppNeed,
    confirm?: { input: AbOwnerConfirmInput; meta?: RequestMeta },
  ): Promise<AbOwnerScope> {
    const access = await this.experiments.ownerAccess(actor.id);
    if (!access.canManage) throw abErrors.ownerIndependentOnly();
    if (need === 'enabled' && !access.app.enabled) {
      throw abErrors.appNotEnabled();
    }
    return {
      storeId: access.storeId,
      ...(confirm
        ? {
            confirm: async (purpose: AbConfirmPurpose) => {
              await this.reauth.verify(
                actor.id,
                {
                  current_password: confirm.input.current_password,
                  totp_code: confirm.input.totp_code,
                },
                { purpose: CONFIRM_PURPOSE[purpose], meta: confirm.meta },
              );
            },
          }
        : {}),
    };
  }

  async create(
    actor: AbActor,
    dto: OwnerCreateAbExperimentDto,
    meta?: RequestMeta,
  ): Promise<AbExperimentDetail> {
    const { current_password, totp_code, ...body } = dto;
    const scope = await this.scope(actor, 'enabled', {
      input: { current_password, totp_code },
      meta,
    });
    return this.experiments.create(
      actor,
      { ...body, store_id: scope.storeId },
      meta,
      scope,
    );
  }

  async update(
    actor: AbActor,
    id: string,
    dto: OwnerUpdateAbExperimentDto,
    meta?: RequestMeta,
  ): Promise<AbExperimentDetail> {
    const { current_password, totp_code, ...body } = dto;
    const scope = await this.scope(actor, 'enabled', {
      input: { current_password, totp_code },
      meta,
    });
    return this.experiments.update(actor, id, body, meta, scope);
  }

  async start(
    actor: AbActor,
    id: string,
    input: AbOwnerConfirmInput,
    meta?: RequestMeta,
  ): Promise<AbExperimentDetail> {
    const scope = await this.scope(actor, 'enabled', { input, meta });
    return this.experiments.start(actor, id, meta, scope);
  }

  async pause(actor: AbActor, id: string, meta?: RequestMeta) {
    const scope = await this.scope(actor, 'available');
    return this.experiments.pause(actor, id, meta, scope);
  }

  async resume(actor: AbActor, id: string, meta?: RequestMeta) {
    const scope = await this.scope(actor, 'enabled');
    return this.experiments.resume(actor, id, meta, scope);
  }

  async duplicate(
    actor: AbActor,
    id: string,
    name: string | undefined,
    meta?: RequestMeta,
  ) {
    const scope = await this.scope(actor, 'enabled');
    return this.experiments.duplicate(actor, id, name, meta, scope);
  }

  async remove(actor: AbActor, id: string, meta?: RequestMeta): Promise<void> {
    const scope = await this.scope(actor, 'available');
    await this.experiments.remove(actor, id, meta, scope);
  }

  async regeneratePreviewToken(actor: AbActor, id: string, meta?: RequestMeta) {
    const scope = await this.scope(actor, 'enabled');
    return this.experiments.regeneratePreviewToken(id, actor, meta, scope);
  }

  /** Product picker of the own store (authoring helper). */
  async productPicker(actor: AbActor, query: AbProductPickerQueryDto) {
    const scope = await this.scope(actor, 'available');
    return this.experiments.productPicker(scope.storeId, query);
  }

  /** Sections of the own published product template (snippet picker). */
  async sections(actor: AbActor) {
    const scope = await this.scope(actor, 'available');
    return this.experiments.sections(scope.storeId);
  }
}
