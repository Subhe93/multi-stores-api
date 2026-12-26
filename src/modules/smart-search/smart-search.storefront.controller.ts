import {
  CanActivate,
  Controller,
  createParamDecorator,
  ExecutionContext,
  Get,
  Header,
  Injectable,
  NotFoundException,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { isPreview } from '../markets/preview-query';
import { StoreAppsService } from '../store-apps/store-apps.service';
import {
  StorefrontViewerGuard,
  Viewer,
  type StorefrontViewer,
} from '../storefront/storefront-gate.service';
import {
  SearchSuggestService,
  type SearchSuggestAnswer,
} from './search-suggest.service';
import {
  normalizeSmartSearchSettings,
  SMART_SEARCH_APP_KEY,
} from './smart-search-settings';

/** The one answer of the route for everything that is not there. */
export const SEARCH_SUGGEST_NOT_AVAILABLE = {
  code: 'NOT_AVAILABLE',
  message: 'Not available.',
} as const;

/**
 * Per IP. The route is called by the shopper's browser while typing (a
 * debounced request per pause), unlike the catalogue reads the storefront
 * server makes.
 */
export const SEARCH_SUGGEST_THROTTLE = {
  default: { limit: 120, ttl: 60_000 },
};

export interface SearchSuggestStoreRequest {
  params?: Record<string, string | undefined>;
  /** Set by the guard: the store the route acts on. */
  searchStoreId?: string;
}

/**
 * Gate of the suggest route. Unknown slug, app off, or suggestions switched
 * off in the app settings: the same neutral 404, so the answer does not
 * tell a store without the app from a store that does not exist. Only the
 * store id by slug and the cached app rows are read.
 */
@Injectable()
export class SmartSearchAvailableGuard implements CanActivate {
  constructor(private readonly storeApps: StoreAppsService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<SearchSuggestStoreRequest>();
    const slug = request.params?.slug;
    const storeId = slug ? await this.storeApps.storeIdBySlug(slug) : null;
    // Null = the app is not in effect for the store.
    const settings = storeId
      ? await this.storeApps.getSettings(storeId, SMART_SEARCH_APP_KEY)
      : null;
    if (
      !storeId ||
      !settings ||
      !normalizeSmartSearchSettings(settings).suggest
    ) {
      throw new NotFoundException(SEARCH_SUGGEST_NOT_AVAILABLE);
    }
    request.searchStoreId = storeId;
    return true;
  }
}

/** The store SmartSearchAvailableGuard resolved from the `:slug` of the route. */
export const SearchStoreId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const id = ctx
      .switchToHttp()
      .getRequest<SearchSuggestStoreRequest>().searchStoreId;
    if (!id) throw new NotFoundException(SEARCH_SUGGEST_NOT_AVAILABLE);
    return id;
  },
);

/**
 * Public read of the smart_search app (plans/smart-search/PLAN.md, stage
 * 1c): instant suggestions while the shopper types. No login, GET only,
 * nothing is written. Not behind @RequireApp: its 403 names the app, and
 * this route answers one neutral 404 (NOT_AVAILABLE) for an unknown store
 * and a store without the app. Throttled per IP, unlike the catalogue
 * routes of StorefrontController, and never cached.
 */
@Controller('storefront')
@UseGuards(SmartSearchAvailableGuard, StorefrontViewerGuard)
export class SmartSearchStorefrontController {
  constructor(private readonly suggestions: SearchSuggestService) {}

  @Get(':slug/search/suggest')
  @Throttle(SEARCH_SUGGEST_THROTTLE)
  @Header('Cache-Control', 'private, no-store')
  suggest(
    @Viewer() viewer: StorefrontViewer | null,
    @SearchStoreId() storeId: string,
    @Param('slug') slug: string,
    // Raw values (typed unknown so the global pipe does not coerce them);
    // the service normalises them and never answers 400 for them.
    @Query('q') q?: unknown,
    @Query('locale') locale?: unknown,
    @Query('market') market?: unknown,
    @Query('preview') preview?: unknown,
    @Query('card') card?: unknown,
  ): Promise<SearchSuggestAnswer> {
    return this.suggestions.suggest({
      slug,
      storeId,
      q,
      locale,
      market: typeof market === 'string' ? market : undefined,
      preview: isPreview(typeof preview === 'string' ? preview : undefined),
      card,
      viewer,
    });
  }
}
