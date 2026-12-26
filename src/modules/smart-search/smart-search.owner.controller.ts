import {
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { RequireApp, Roles } from '../../common/decorators';
import {
  RequireAppGuard,
  type RequestWithAppStore,
} from '../../common/guards/require-app.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SearchDirtyService } from './search-dirty.service';
import {
  SearchIndexService,
  type SearchIndexStatus,
} from './search-index.service';
import {
  SearchVectorService,
  type SemanticStatusView,
} from './semantic/search-vector.service';

/** Answer of both owner routes (the dashboard app card). */
export interface SmartSearchIndexStatusView {
  /** EMPTY = never built, BUILDING = first build running, READY = answering. */
  status: SearchIndexStatus;
  /** A build is running now (first build or a refresh of a READY index). */
  building: boolean;
  /** A rebuild is waiting for the worker. */
  queued: boolean;
  /** Search documents (one per product and language). */
  doc_count: number;
  /** Distinct words of the store's documents. */
  term_count: number;
  /** End of the last completed build (ISO), or null. */
  built_at: Date | null;
  /** The last build failed; the worker retries it. */
  has_error: boolean;
  /** Stage 2: the store's "near / related" layer (always present). */
  semantic: SemanticStatusView;
}

/**
 * Creator routes of the smart_search app: index status and rebuild trigger
 * for the dashboard app card. Same guards as the other app owner routes
 * (feeds/my): JWT, CREATOR role, and the app in effect for the creator's
 * store (403 STORE_APP_NOT_ENABLED otherwise). The store is the one
 * RequireAppGuard resolved from the token; no id comes from the request.
 */
@Controller('smart-search/my')
@UseGuards(AuthGuard('jwt'), RolesGuard, RequireAppGuard)
@Roles(UserRole.CREATOR)
@RequireApp('smart_search')
export class SmartSearchOwnerController {
  constructor(
    private readonly index: SearchIndexService,
    private readonly dirty: SearchDirtyService,
    private readonly vectors: SearchVectorService,
  ) {}

  /**
   * State of my store's index. A store that has the app but no index yet
   * (just enabled) is queued here as well, so the first build does not wait
   * for the worker's own sweep.
   */
  @Get('status')
  async status(
    @Req() req: RequestWithAppStore,
  ): Promise<SmartSearchIndexStatusView> {
    const storeId = storeIdOf(req);
    const state = await this.index.stateOf(storeId);
    let queued = await this.dirty.isQueued(storeId);
    if (state.status === 'EMPTY' && !state.building && !queued) {
      await this.dirty.queue(storeId, true);
      queued = true;
    }
    return { ...state, queued, semantic: await this.vectors.statusOf(storeId) };
  }

  /** Queues a full rebuild now (no debounce). Idempotent while queued. */
  @Post('rebuild')
  @HttpCode(200)
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async rebuild(
    @Req() req: RequestWithAppStore,
  ): Promise<SmartSearchIndexStatusView> {
    const storeId = storeIdOf(req);
    await this.index.clearError(storeId);
    // Also the back-off of a failed vector pass; it never forces a bulk
    // build outside the nightly window.
    await this.vectors.clearError(storeId);
    await this.dirty.queue(storeId, true);
    const state = await this.index.stateOf(storeId);
    return {
      ...state,
      queued: true,
      semantic: await this.vectors.statusOf(storeId),
    };
  }
}

function storeIdOf(req: RequestWithAppStore): string {
  // Set by RequireAppGuard for every request that reaches a handler.
  if (!req.appStoreId) {
    throw new ForbiddenException({
      code: 'STORE_APP_NOT_ENABLED',
      message: 'The "smart_search" app is not enabled for this store.',
    });
  }
  return req.appStoreId;
}
