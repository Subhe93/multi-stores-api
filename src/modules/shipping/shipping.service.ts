import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, ShippingMethodType, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CreateShippingProfileDto,
  UpdateShippingProfileDto,
  CreateShippingZoneDto,
  UpdateShippingZoneDto,
  CreateShippingMethodDto,
  UpdateShippingMethodDto,
  CalculateShippingDto,
  EstimateShippingDto,
  EarlyShippingCostDto,
} from './dto/shipping.dto';
import {
  lineRequiresShipping,
  PRODUCT_SHIPPING_SELECT,
} from '../../common/shipping/requires-shipping';
import { readStoredCheckoutSettings } from '../stores/checkout-settings';
import {
  cheapestDeliveryRate,
  type DeliveryRateOutcome,
  type ProductDeliveryRate,
} from './product-delivery-rate';

type OwnerType = 'provider' | 'creator';

/**
 * The profile owner a request acts as: the Provider.id / Creator.id the
 * `provider_id` / `creator_id` columns reference (never the User.id).
 */
export interface ShippingOwner {
  ownerType: OwnerType;
  ownerId: string;
}

/** One shipping method priced for a destination (API-CONTRACT-C). */
export interface QuotedShippingMethod {
  id: string;
  /** Display name resolved from translations[locale], else the default name. */
  name: string;
  type: ShippingMethodType;
  /** Major units, rounded to cents. */
  cost: number;
  estimated_days: { min: number; max: number };
  free_shipping: boolean;
}

/**
 * Markets app: converts between the market currency of a storefront request
 * and the base currency zones and methods are priced in.
 */
export interface ShippingMoney {
  toBase(amount: number): number;
  fromBase(amount: number): number;
}

/**
 * Input of quoteForItems(). `lines_prefiltered` is for internal callers only
 * (it is not a field of the HTTP DTO, so the validation pipe rejects it from
 * a client): the caller already decided PER LINE which products ship
 * (the order quote: `lineRequiresShipping(product, variant)`) and sends only
 * those ids, so the product-level filter below is skipped. This is what
 * keeps a later per-variant override correct: a physical variant of a
 * product whose own flag is off still gets its rates.
 */
export interface ShippingQuoteInput extends EstimateShippingDto {
  lines_prefiltered?: true;
}

/** What quoteForItems() returns: every method the customer may pick. */
export interface ShippingItemsQuote {
  available: boolean;
  message?: string;
  methods: QuotedShippingMethod[];
  /**
   * Present (always `false`) only when none of the products requires
   * shipping (services / digital products): no rates, no shipping step.
   */
  requires_shipping?: false;
}

/** Legacy single-cost shape kept for calculateForItems() callers. */
export type ShippingCostQuote =
  | {
      available: true;
      cost: number;
      estimated_days: { min: number; max: number } | null;
      free_shipping: boolean;
    }
  | { available: false; message: string };

// A method as quoted for one profile, before profiles are merged. `matchKey`
// is what methods are matched on across profiles (the default name).
interface ProfileMethodQuote extends QuotedShippingMethod {
  matchKey: string;
}

type ZoneWithMethods = Prisma.ShippingZoneGetPayload<{
  include: { methods: true };
}>;

type ProfileWithZones = Prisma.ShippingProfileGetPayload<{
  include: { zones: { include: { methods: true } } };
}>;

/** What quoteForItems() resolved before pricing (see resolveQuoteProfiles). */
interface ResolvedQuoteProfiles {
  requiresShipping: boolean;
  profileIds: string[];
  profiles: ProfileWithZones[];
}

const SHIPPING_UNAVAILABLE = 'Shipping not available to this country';
// Name of the implicit method a zone without method rows falls back to.
const FALLBACK_METHOD_NAME = 'Standard shipping';

// Methods are always returned in their configured order.
const methodsOrderBy: Prisma.ShippingMethodOrderByWithRelationInput[] = [
  { sort_order: 'asc' },
  { created_at: 'asc' },
];
const zonesInclude = {
  zones: { include: { methods: { orderBy: methodsOrderBy } } },
} satisfies Prisma.ShippingProfileInclude;
const methodsInclude = {
  methods: { orderBy: methodsOrderBy },
} satisfies Prisma.ShippingZoneInclude;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function matchKeyOf(name: string): string {
  return name.trim().toLowerCase();
}

/** Longest display name a translated shipping method may carry. */
const MAX_TRANSLATION_LENGTH = 120;

/**
 * Keep only string values of a translations map (anything else is dropped).
 * A value longer than MAX_TRANSLATION_LENGTH is rejected rather than
 * truncated: the map is free-form JSON, so this is the only place it is
 * validated.
 */
function cleanTranslations(
  input: Record<string, unknown> | null | undefined,
): Record<string, string> | null {
  if (!input || typeof input !== 'object') return null;
  const out: Record<string, string> = {};
  for (const [locale, value] of Object.entries(input)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const trimmed = value.trim();
    if (trimmed.length > MAX_TRANSLATION_LENGTH) {
      throw new BadRequestException({
        code: 'SHIPPING_METHOD_TRANSLATION_TOO_LONG',
        message: `A translated name may be at most ${MAX_TRANSLATION_LENGTH} characters (${locale}).`,
      });
    }
    out[locale.trim().toLowerCase()] = trimmed;
  }
  return Object.keys(out).length ? out : null;
}

/** translations[locale] → translations[language] → default name. */
export function resolveShippingMethodName(
  method: { name: string; translations?: unknown },
  locale?: string | null,
): string {
  const map =
    method.translations && typeof method.translations === 'object'
      ? (method.translations as Record<string, unknown>)
      : null;
  if (map && locale) {
    const lower = locale.toLowerCase();
    const lang = lower.split(/[-_]/)[0];
    for (const key of [locale, lower, lang]) {
      const value = map[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  return method.name;
}

/** The product columns the profile resolution reads. */
export interface ProfileSourceProduct {
  shipping_profile_id: string | null;
  provider_id: string | null;
  creator_id: string | null;
}

/**
 * Where a product's shipping profile comes from: its own profile, else the
 * default profile of its provider, else (creator-only product) the default
 * profile of its creator. A provider product never falls back to the
 * creator. The single rule behind resolveProfileIds() and the batched
 * deliveryRatesForProducts().
 */
export function shippingProfileSource(
  product: ProfileSourceProduct,
):
  | { kind: 'own'; profileId: string }
  | { kind: 'provider' | 'creator'; ownerId: string }
  | null {
  if (product.shipping_profile_id) {
    return { kind: 'own', profileId: product.shipping_profile_id };
  }
  if (product.provider_id) {
    return { kind: 'provider', ownerId: product.provider_id };
  }
  if (product.creator_id) {
    return { kind: 'creator', ownerId: product.creator_id };
  }
  return null;
}

/** One product of deliveryRatesForProducts(). */
export interface DeliveryRateProduct extends ProfileSourceProduct {
  id: string;
  /** Price of ONE unit in the response currency (market currency if any). */
  subtotal: number;
  requires_shipping?: boolean | null;
}

/** A destination's cheapest delivery rate plus the chosen method's name. */
export interface ProductDeliveryRateWithService extends ProductDeliveryRate {
  /** Null for the implicit free rate of a product without a profile. */
  service: string | null;
}

export interface ProductDeliveryRates {
  requires_shipping: boolean;
  /** Request order; a country with nothing to publish is absent. */
  rates: ProductDeliveryRateWithService[];
}

/** Cheapest method; ties keep the configured order. */
function cheapestOf<T extends { cost: number }>(methods: T[]): T | null {
  let best: T | null = null;
  for (const m of methods) if (!best || m.cost < best.cost) best = m;
  return best;
}

@Injectable()
export class ShippingService {
  constructor(private prisma: PrismaService) {}

  // ── Owner resolution ──────────────────────────────────────────────────────

  /**
   * Map the authenticated user to the shipping profile owner. Profiles are
   * keyed by Provider.id / Creator.id, so the User.id must be resolved through
   * the role's profile row. Admins own nothing: `undefined` skips ownership
   * checks in the owner-scoped methods.
   */
  async resolveOwner(
    userId: string,
    role: UserRole,
  ): Promise<ShippingOwner | undefined> {
    if (role === UserRole.PROVIDER) {
      const provider = await this.prisma.provider.findUnique({
        where: { user_id: userId },
        select: { id: true },
      });
      if (!provider) throw this.ownerNotFound();
      return { ownerType: 'provider', ownerId: provider.id };
    }
    if (role === UserRole.CREATOR) {
      const creator = await this.prisma.creator.findUnique({
        where: { user_id: userId },
        select: { id: true },
      });
      if (!creator) throw this.ownerNotFound();
      return { ownerType: 'creator', ownerId: creator.id };
    }
    return undefined;
  }

  /** Like resolveOwner() for routes only providers/creators may call. */
  async requireOwner(userId: string, role: UserRole): Promise<ShippingOwner> {
    const owner = await this.resolveOwner(userId, role);
    if (!owner) throw this.ownerNotFound();
    return owner;
  }

  private ownerNotFound() {
    return new NotFoundException({
      code: 'SHIPPING_OWNER_NOT_FOUND',
      message: 'Provider or creator profile not found for this user',
    });
  }

  // ── Profiles ──────────────────────────────────────────────────────────────

  async createProfile(
    ownerId: string,
    ownerType: OwnerType,
    dto: CreateShippingProfileDto,
  ) {
    const { zones, ...data } = dto;

    return this.prisma.shippingProfile.create({
      data: {
        ...data,
        ...(ownerType === 'provider'
          ? { provider_id: ownerId }
          : { creator_id: ownerId }),
        ...(zones && { zones: { create: zones.map(this.zoneCreateData) } }),
      },
      include: zonesInclude,
    });
  }

  async getProfiles(ownerId: string, ownerType: OwnerType) {
    const where =
      ownerType === 'provider'
        ? { provider_id: ownerId }
        : { creator_id: ownerId };

    return this.prisma.shippingProfile.findMany({
      where,
      include: zonesInclude,
    });
  }

  /**
   * Assert the profile belongs to the requester. No owner type means the
   * requester is an admin — only existence is checked. Foreign profiles get
   * a 404 (not 403) so profile ids are not enumerable.
   */
  private async assertProfileOwned(
    profileId: string,
    ownerId?: string,
    ownerType?: OwnerType,
  ) {
    const ownerWhere = ownerType
      ? ownerType === 'provider'
        ? { provider_id: ownerId }
        : { creator_id: ownerId }
      : {};
    const profile = await this.prisma.shippingProfile.findFirst({
      where: { id: profileId, ...ownerWhere },
    });
    if (!profile)
      throw new NotFoundException({
        code: 'SHIPPING_PROFILE_NOT_FOUND',
        message: 'Shipping profile not found',
      });
    return profile;
  }

  /** Rename a profile the requester owns; returns it with its zones. */
  async updateProfile(
    id: string,
    dto: UpdateShippingProfileDto,
    ownerId: string,
    ownerType: OwnerType,
  ) {
    await this.assertProfileOwned(id, ownerId, ownerType);
    return this.prisma.shippingProfile.update({
      where: { id },
      data: { name: dto.name.trim() },
      include: zonesInclude,
    });
  }

  async deleteProfile(id: string, ownerId: string, ownerType: OwnerType) {
    const where =
      ownerType === 'provider'
        ? { provider_id: ownerId }
        : { creator_id: ownerId };
    const profile = await this.prisma.shippingProfile.findFirst({
      where: { id, ...where },
    });
    if (!profile)
      throw new NotFoundException({
        code: 'SHIPPING_PROFILE_NOT_FOUND',
        message: 'Shipping profile not found',
      });
    // Delete all zones first (methods cascade), then the profile
    await this.prisma.shippingZone.deleteMany({ where: { profile_id: id } });
    return this.prisma.shippingProfile.delete({ where: { id } });
  }

  async setDefaultProfile(id: string, ownerId: string, ownerType: OwnerType) {
    const where =
      ownerType === 'provider'
        ? { provider_id: ownerId }
        : { creator_id: ownerId };
    // Only the owner's own profile may become their default.
    await this.assertProfileOwned(id, ownerId, ownerType);
    // Clear current default, then set the new one
    await this.prisma.shippingProfile.updateMany({
      where,
      data: { is_default: false },
    });
    return this.prisma.shippingProfile.update({
      where: { id },
      data: { is_default: true },
      include: zonesInclude,
    });
  }

  // ── Zones ─────────────────────────────────────────────────────────────────

  /** Assert the zone's parent profile belongs to the requester (admin skips). */
  private async assertZoneOwned(
    zoneId: string,
    ownerId?: string,
    ownerType?: OwnerType,
  ) {
    const zone = await this.prisma.shippingZone.findUnique({
      where: { id: zoneId },
      include: { profile: { select: { provider_id: true, creator_id: true } } },
    });
    if (!zone)
      throw new NotFoundException({
        code: 'SHIPPING_ZONE_NOT_FOUND',
        message: 'Shipping zone not found',
      });
    if (ownerType) {
      const profileOwnerId =
        ownerType === 'provider'
          ? zone.profile.provider_id
          : zone.profile.creator_id;
      if (profileOwnerId !== ownerId) {
        throw new NotFoundException({
          code: 'SHIPPING_ZONE_NOT_FOUND',
          message: 'Shipping zone not found',
        });
      }
    }
    return zone;
  }

  // Nested-create payload for a zone: the legacy cost columns default to a
  // free, same-day zone when the dashboard sends methods instead.
  private zoneCreateData = (
    dto: CreateShippingZoneDto,
  ): Prisma.ShippingZoneCreateWithoutProfileInput => {
    const { methods, ...zone } = dto;
    const daysMin = zone.estimated_days_min ?? 0;
    return {
      ...zone,
      base_cost: zone.base_cost ?? 0,
      per_item_cost: zone.per_item_cost ?? 0,
      estimated_days_min: daysMin,
      estimated_days_max: Math.max(zone.estimated_days_max ?? daysMin, daysMin),
      ...(methods?.length && {
        methods: { create: methods.map((m) => this.methodCreateData(m)) },
      }),
    };
  };

  async addZone(
    profileId: string,
    dto: CreateShippingZoneDto,
    ownerId?: string,
    ownerType?: OwnerType,
  ) {
    await this.assertProfileOwned(profileId, ownerId, ownerType);
    return this.prisma.shippingZone.create({
      data: { profile_id: profileId, ...this.zoneCreateData(dto) },
      include: methodsInclude,
    });
  }

  async updateZone(
    id: string,
    dto: UpdateShippingZoneDto,
    ownerId?: string,
    ownerType?: OwnerType,
  ) {
    await this.assertZoneOwned(id, ownerId, ownerType);
    return this.prisma.shippingZone.update({
      where: { id },
      data: dto,
      include: methodsInclude,
    });
  }

  async deleteZone(id: string, ownerId?: string, ownerType?: OwnerType) {
    await this.assertZoneOwned(id, ownerId, ownerType);
    return this.prisma.shippingZone.delete({ where: { id } });
  }

  // ── Methods ───────────────────────────────────────────────────────────────

  private assertDaysRange(min?: number, max?: number) {
    if (min != null && max != null && max < min) {
      throw new BadRequestException({
        code: 'SHIPPING_METHOD_DAYS_INVALID',
        message:
          'estimated_days_max must be greater than or equal to estimated_days_min',
      });
    }
  }

  private methodCreateData(
    dto: CreateShippingMethodDto,
  ): Prisma.ShippingMethodCreateWithoutZoneInput {
    this.assertDaysRange(dto.estimated_days_min, dto.estimated_days_max);
    const translations = cleanTranslations(dto.translations);
    return {
      name: dto.name.trim(),
      translations: translations ?? Prisma.DbNull,
      type: dto.type ?? ShippingMethodType.DELIVERY,
      base_cost: dto.base_cost,
      per_item_cost: dto.per_item_cost ?? 0,
      free_threshold: dto.free_threshold ?? null,
      estimated_days_min: dto.estimated_days_min,
      estimated_days_max: dto.estimated_days_max,
      is_active: dto.is_active ?? true,
      sort_order: dto.sort_order ?? 0,
    };
  }

  /** Assert the method's zone → profile belongs to the requester (admin skips). */
  private async assertMethodOwned(
    methodId: string,
    ownerId?: string,
    ownerType?: OwnerType,
  ) {
    const method = await this.prisma.shippingMethod.findUnique({
      where: { id: methodId },
      include: {
        zone: {
          select: {
            profile: { select: { provider_id: true, creator_id: true } },
          },
        },
      },
    });
    const notFound = () =>
      new NotFoundException({
        code: 'SHIPPING_METHOD_NOT_FOUND',
        message: 'Shipping method not found',
      });
    if (!method) throw notFound();
    if (ownerType) {
      const profileOwnerId =
        ownerType === 'provider'
          ? method.zone.profile.provider_id
          : method.zone.profile.creator_id;
      if (profileOwnerId !== ownerId) throw notFound();
    }
    return method;
  }

  async addMethod(
    zoneId: string,
    dto: CreateShippingMethodDto,
    ownerId?: string,
    ownerType?: OwnerType,
  ) {
    await this.assertZoneOwned(zoneId, ownerId, ownerType);
    return this.prisma.shippingMethod.create({
      data: { zone_id: zoneId, ...this.methodCreateData(dto) },
    });
  }

  async updateMethod(
    id: string,
    dto: UpdateShippingMethodDto,
    ownerId?: string,
    ownerType?: OwnerType,
  ) {
    const existing = await this.assertMethodOwned(id, ownerId, ownerType);
    this.assertDaysRange(
      dto.estimated_days_min ?? existing.estimated_days_min,
      dto.estimated_days_max ?? existing.estimated_days_max,
    );
    const { translations, name, ...rest } = dto;
    const data: Prisma.ShippingMethodUpdateInput = { ...rest };
    if (name !== undefined) data.name = name.trim();
    if (translations !== undefined) {
      data.translations = cleanTranslations(translations) ?? Prisma.DbNull;
    }
    return this.prisma.shippingMethod.update({ where: { id }, data });
  }

  async deleteMethod(id: string, ownerId?: string, ownerType?: OwnerType) {
    await this.assertMethodOwned(id, ownerId, ownerType);
    return this.prisma.shippingMethod.delete({ where: { id } });
  }

  // ── Quotes ────────────────────────────────────────────────────────────────

  /**
   * Price every method of the zone for a destination. A zone with no method
   * rows at all is priced from its legacy cost columns as one "Standard
   * shipping" method (id `zone:<id>`), so pre-migration data keeps working.
   *
   * With `hide_others_when_free` on, once at least one active method is free
   * because its `free_threshold` is met, only those methods are returned:
   * every other method (also one that is free by price, e.g. a 0 kr pickup)
   * is hidden, like WooCommerce's "Hide shipping methods" in hide_all mode.
   */
  private quoteZone(
    zone: ZoneWithMethods,
    itemCount: number,
    subtotal: number,
    locale?: string | null,
  ): ProfileMethodQuote[] {
    const thresholdMet = (m: { free_threshold: Prisma.Decimal | null }) =>
      m.free_threshold != null && subtotal >= Number(m.free_threshold);
    const price = (m: {
      base_cost: Prisma.Decimal;
      per_item_cost: Prisma.Decimal;
      free_threshold: Prisma.Decimal | null;
    }) => {
      let cost = Number(m.base_cost) + Number(m.per_item_cost) * itemCount;
      if (thresholdMet(m)) cost = 0;
      return round2(cost);
    };

    if (zone.methods.length === 0) {
      const cost = price(zone);
      return [
        {
          id: `zone:${zone.id}`,
          name: FALLBACK_METHOD_NAME,
          matchKey: matchKeyOf(FALLBACK_METHOD_NAME),
          type: ShippingMethodType.DELIVERY,
          cost,
          estimated_days: {
            min: zone.estimated_days_min,
            max: zone.estimated_days_max,
          },
          free_shipping: cost === 0,
        },
      ];
    }

    let active = zone.methods.filter((m) => m.is_active);
    if (zone.hide_others_when_free) {
      const freeByThreshold = active.filter(thresholdMet);
      if (freeByThreshold.length > 0) active = freeByThreshold;
    }

    return active.map((m) => {
      const cost = price(m);
      return {
        id: m.id,
        name: resolveShippingMethodName(m, locale),
        matchKey: matchKeyOf(m.name),
        type: m.type,
        cost,
        estimated_days: {
          min: m.estimated_days_min,
          max: m.estimated_days_max,
        },
        free_shipping: cost === 0,
      };
    });
  }

  private findZone(
    zones: ZoneWithMethods[],
    countryCode: string,
  ): ZoneWithMethods | undefined {
    const wanted = countryCode.trim().toUpperCase();
    return zones.find((z) =>
      z.countries.some((c) => c.trim().toUpperCase() === wanted),
    );
  }

  /**
   * Combine per-profile quotes (a marketplace cart spanning several
   * fulfillers) into one list, matched by method name: a method is offered
   * only when every profile has it, priced at the highest cost and the widest
   * day range across them. When nothing is common, the cheapest method of each
   * profile is merged the same way under the first profile's method, so a
   * destination every profile can ship to is never left without an option.
   */
  private mergeProfileQuotes(
    perProfile: ProfileMethodQuote[][],
  ): QuotedShippingMethod[] {
    if (perProfile.length === 0) return [];

    const merge = (
      lead: ProfileMethodQuote,
      matches: ProfileMethodQuote[],
    ): QuotedShippingMethod => {
      const cost = Math.max(...matches.map((m) => m.cost));
      return {
        id: lead.id,
        name: lead.name,
        type: lead.type,
        cost,
        estimated_days: {
          min: Math.min(...matches.map((m) => m.estimated_days.min)),
          max: Math.max(...matches.map((m) => m.estimated_days.max)),
        },
        free_shipping: cost === 0,
      };
    };

    // A single profile: its methods as quoted (merge() just strips matchKey).
    if (perProfile.length === 1) {
      return perProfile[0].map((m) => merge(m, [m]));
    }

    const [first, ...others] = perProfile;
    const common = first.filter((m) =>
      others.every((p) => p.some((x) => x.matchKey === m.matchKey)),
    );
    if (common.length > 0) {
      return common.map((m) =>
        merge(m, [
          m,
          ...others.map((p) => p.find((x) => x.matchKey === m.matchKey)!),
        ]),
      );
    }

    const cheapest = perProfile.map((p) => cheapestOf(p));
    if (cheapest.some((m) => !m)) return [];
    const [lead, ...rest] = cheapest as ProfileMethodQuote[];
    return [merge(lead, [lead, ...rest])];
  }

  /**
   * Shipping profiles the given products ship under: the product's own
   * profile, else its provider's / creator's default profile. Custom products
   * resolve through their base product.
   *
   * A product that requires no shipping (service / digital product) is
   * skipped: it contributes no profile and never inherits a default one.
   * `requiresShipping` is false only when at least one product was found and
   * none of them requires shipping.
   *
   * The filter here is per PRODUCT (the public `/shipping/estimate` and
   * `/shipping/countries` take product ids only). A caller that decided per
   * line passes `linesPrefiltered` and every id it sends counts as shippable.
   * When the per-variant override is added, those two public routes also
   * need the variant ids to stay exact; the order quote already is.
   */
  private async resolveProfileIds(
    productIds: string[],
    opts: { linesPrefiltered?: boolean } = {},
  ): Promise<{ profileIds: string[]; requiresShipping: boolean }> {
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      select: {
        id: true,
        shipping_profile_id: true,
        provider_id: true,
        creator_id: true,
        ...PRODUCT_SHIPPING_SELECT,
      },
    });

    // Also check for custom products whose underlying product might not be in the list
    const missingIds = productIds.filter(
      (pid) => !products.find((p) => p.id === pid),
    );
    if (missingIds.length > 0) {
      const customProducts = await this.prisma.customProduct.findMany({
        where: { id: { in: missingIds } },
        select: {
          product: {
            select: {
              id: true,
              shipping_profile_id: true,
              provider_id: true,
              creator_id: true,
              ...PRODUCT_SHIPPING_SELECT,
            },
          },
        },
      });
      for (const cp of customProducts) {
        if (cp.product && !products.find((p) => p.id === cp.product.id)) {
          products.push(cp.product);
        }
      }
    }

    const profileIds = new Set<string>();
    let anyRequiresShipping = false;
    for (const prod of products) {
      if (!opts.linesPrefiltered && !lineRequiresShipping(prod)) continue;
      anyRequiresShipping = true;
      const source = shippingProfileSource(prod);
      if (!source) continue;
      if (source.kind === 'own') {
        profileIds.add(source.profileId);
      } else if (source.kind === 'provider') {
        const defaultProfile = await this.prisma.shippingProfile.findFirst({
          where: { provider_id: source.ownerId, is_default: true },
          select: { id: true },
        });
        if (defaultProfile) profileIds.add(defaultProfile.id);
      } else {
        // Creator-only product: fall back to the creator's default profile.
        const defaultProfile = await this.prisma.shippingProfile.findFirst({
          where: { creator_id: source.ownerId, is_default: true },
          select: { id: true },
        });
        if (defaultProfile) profileIds.add(defaultProfile.id);
      }
    }
    return {
      profileIds: [...profileIds],
      requiresShipping: products.length === 0 || anyRequiresShipping,
    };
  }

  /**
   * Every shipping method the customer may pick for these products and this
   * destination (API-CONTRACT-C). Products with no shipping profile at all
   * ship free: `available: true` with an empty `methods` list.
   */
  async quoteForItems(dto: ShippingQuoteInput): Promise<ShippingItemsQuote> {
    const resolved = await this.resolveQuoteProfiles(dto.product_ids, {
      linesPrefiltered: dto.lines_prefiltered === true,
    });
    return this.quoteResolved(resolved, dto);
  }

  /**
   * First half of quoteForItems(): the profiles (with zones and methods)
   * the products ship under, in resolution order. Split out so one
   * resolution can price several (item count, subtotal) cases.
   */
  private async resolveQuoteProfiles(
    productIds: string[],
    opts: { linesPrefiltered?: boolean } = {},
  ): Promise<ResolvedQuoteProfiles> {
    const { profileIds, requiresShipping } = await this.resolveProfileIds(
      productIds,
      opts,
    );
    if (!requiresShipping || profileIds.length === 0) {
      return { requiresShipping, profileIds, profiles: [] };
    }
    const profiles = await this.prisma.shippingProfile.findMany({
      where: { id: { in: profileIds } },
      include: zonesInclude,
    });
    // Keep the resolution order so "first profile" is deterministic.
    profiles.sort(
      (a, b) => profileIds.indexOf(a.id) - profileIds.indexOf(b.id),
    );
    return { requiresShipping, profileIds, profiles };
  }

  /** Second half of quoteForItems(): price resolved profiles for one case. */
  private quoteResolved(
    resolved: ResolvedQuoteProfiles,
    dto: Pick<
      ShippingQuoteInput,
      'country_code' | 'item_count' | 'subtotal' | 'locale'
    >,
  ): ShippingItemsQuote {
    // Nothing to ship (services / digital products only): no rates and no
    // zone lookup, so no destination is ever "unavailable".
    if (!resolved.requiresShipping) {
      return { available: true, methods: [], requires_shipping: false };
    }
    if (resolved.profileIds.length === 0) {
      return { available: true, methods: [] };
    }

    const perProfile: ProfileMethodQuote[][] = [];
    for (const profile of resolved.profiles) {
      const zone = this.findZone(profile.zones, dto.country_code);
      if (!zone) {
        return { available: false, message: SHIPPING_UNAVAILABLE, methods: [] };
      }
      const methods = this.quoteZone(
        zone,
        dto.item_count,
        dto.subtotal,
        dto.locale,
      );
      // A zone whose methods are all switched off ships nowhere.
      if (methods.length === 0) {
        return { available: false, message: SHIPPING_UNAVAILABLE, methods: [] };
      }
      perProfile.push(methods);
    }

    return { available: true, methods: this.mergeProfileQuotes(perProfile) };
  }

  /**
   * Whether the store shows the shipping cost early on its product pages
   * (`checkout_settings.show_shipping_early`, M177 step 2). Off by default.
   */
  async earlyShippingEnabled(storeId: string): Promise<boolean> {
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { checkout_settings: true },
    });
    return (
      readStoredCheckoutSettings(store?.checkout_settings)
        .show_shipping_early === true
    );
  }

  /**
   * `POST /shipping/early-cost` (M177 step 2): the cheapest DELIVERY cost of
   * ONE product for a destination, for several (item count, subtotal) cases
   * of a cart holding only that product. Every case goes through the same
   * code as quoteForItems() (profile resolution, findZone, quoteZone,
   * mergeProfileQuotes), so a figure equals what POST /orders/quote offers
   * for that delivery method. `money` converts like estimate().
   *
   * A case is null (the storefront shows nothing) when no figure can be
   * promised: the product needs no shipping, has no shipping profile, the
   * country has no zone or more than one zone of the profile lists it, the
   * destination is unavailable, or no DELIVERY method is offered.
   * The caller checks the store switch (earlyShippingEnabled).
   */
  async earlyCosts(
    dto: EarlyShippingCostDto,
    money?: ShippingMoney | null,
  ): Promise<{ costs: (number | null)[] }> {
    const none = { costs: dto.scenarios.map(() => null) };
    const resolved = await this.resolveQuoteProfiles([dto.product_id]);
    if (!resolved.requiresShipping || resolved.profiles.length === 0) {
      return none;
    }
    const wanted = dto.country_code.trim().toUpperCase();
    const ambiguous = resolved.profiles.some(
      (p) =>
        p.zones.filter((z) =>
          z.countries.some((c) => c.trim().toUpperCase() === wanted),
        ).length > 1,
    );
    if (ambiguous) return none;

    const costs = dto.scenarios.map((scenario) => {
      const quote = this.quoteResolved(resolved, {
        country_code: dto.country_code,
        item_count: scenario.item_count,
        subtotal: money ? money.toBase(scenario.subtotal) : scenario.subtotal,
      });
      if (!quote.available) return null;
      const cheapest = cheapestOf(
        quote.methods.filter((m) => m.type === ShippingMethodType.DELIVERY),
      );
      if (!cheapest) return null;
      return money ? money.fromBase(cheapest.cost) : cheapest.cost;
    });
    return { costs };
  }

  /**
   * Destination countries every one of these products can ship to, resolved
   * exactly like quoteForItems: per profile, a country counts when its first
   * matching zone has at least one active method (or no method rows at all,
   * the legacy single-cost zone). The result is the intersection across the
   * cart's profiles, sorted. `restricted: false` when no product has a
   * shipping profile (such a cart ships free anywhere): the checkout then
   * keeps its full country list.
   */
  async shippableCountries(productIds: string[]): Promise<{
    restricted: boolean;
    countries: string[];
    /** Present (always `false`) only when no product requires shipping. */
    requires_shipping?: false;
  }> {
    const { profileIds, requiresShipping } =
      await this.resolveProfileIds(productIds);
    // Nothing to ship: shipping zones never restrict the country list.
    if (!requiresShipping) {
      return { restricted: false, countries: [], requires_shipping: false };
    }
    if (profileIds.length === 0) return { restricted: false, countries: [] };
    const profiles = await this.prisma.shippingProfile.findMany({
      where: { id: { in: profileIds } },
      include: zonesInclude,
    });
    let common: Set<string> | null = null;
    for (const profile of profiles) {
      const own = new Set<string>();
      const candidates = new Set(
        profile.zones.flatMap((z) =>
          z.countries.map((c) => c.trim().toUpperCase()),
        ),
      );
      for (const country of candidates) {
        if (!/^[A-Z]{2}$/.test(country)) continue;
        const zone = this.findZone(profile.zones, country);
        if (
          zone &&
          (zone.methods.length === 0 || zone.methods.some((m) => m.is_active))
        ) {
          own.add(country);
        }
      }
      const prev: Set<string> | null = common;
      common = prev ? new Set([...prev].filter((c) => own.has(c))) : own;
    }
    // No profile row found (quoteForItems then quotes free shipping too).
    if (!common) return { restricted: false, countries: [] };
    return { restricted: true, countries: [...(common as Set<string>)].sort() };
  }

  /**
   * Free-shipping threshold of one product for a destination country (M4.1
   * §4.7, variation-card badge), in the base currency. Same profile and zone
   * resolution as checkout: the lowest `free_threshold` of the zone's active
   * DELIVERY methods, or the zone's legacy column when it has no methods.
   * Null when the product has no profile, the country no zone, or no method
   * ever ships free.
   */
  async freeThresholdFor(
    productId: string,
    countryCode: string | null | undefined,
    /**
     * The product's own profile with its zones and methods when the caller
     * already loaded it (storefront product read); skips the resolution.
     */
    loadedProfile?: { zones: ZoneWithMethods[] } | null,
  ): Promise<number | null> {
    const country = countryCode?.trim().toUpperCase();
    if (!country) return null;
    let profile: { zones: ZoneWithMethods[] } | null = loadedProfile ?? null;
    if (!profile) {
      // A product that requires no shipping resolves to no profile, so its
      // threshold is null.
      const {
        profileIds: [profileId],
      } = await this.resolveProfileIds([productId]);
      if (!profileId) return null;
      profile = await this.prisma.shippingProfile.findUnique({
        where: { id: profileId },
        include: zonesInclude,
      });
    }
    const zone = profile ? this.findZone(profile.zones, country) : undefined;
    if (!zone) return null;
    if (zone.methods.length === 0) {
      return zone.free_threshold != null ? Number(zone.free_threshold) : null;
    }
    const thresholds = zone.methods
      .filter(
        (m) =>
          m.is_active &&
          m.type === ShippingMethodType.DELIVERY &&
          m.free_threshold != null,
      )
      .map((m) => Number(m.free_threshold));
    return thresholds.length > 0 ? Math.min(...thresholds) : null;
  }

  /**
   * Back-compat wrapper: the cheapest quoted method as the single cost the
   * pre-methods API returned. Nothing new should depend on it.
   */
  async calculateForItems(
    dto: EstimateShippingDto,
  ): Promise<ShippingCostQuote> {
    const quote = await this.quoteForItems(dto);
    if (!quote.available) {
      return {
        available: false,
        message: quote.message ?? SHIPPING_UNAVAILABLE,
      };
    }
    const cheapest = cheapestOf(quote.methods);
    if (!cheapest) {
      return {
        available: true,
        cost: 0,
        free_shipping: true,
        estimated_days: null,
      };
    }
    return {
      available: true,
      cost: cheapest.cost,
      estimated_days: cheapest.estimated_days,
      free_shipping: cheapest.cost === 0,
    };
  }

  /**
   * `POST /shipping/estimate`: the full quote plus the legacy cheapest cost.
   * `money` (markets app) converts the market-currency subtotal to the base
   * currency the zones are priced in, and the quoted costs back.
   */
  async estimate(dto: EstimateShippingDto, money?: ShippingMoney | null) {
    const quote = await this.quoteForItems(
      money ? { ...dto, subtotal: money.toBase(dto.subtotal) } : dto,
    );
    if (!quote.available) return quote;
    this.toResponseMoney(quote, money);
    const cheapest = cheapestOf(quote.methods);
    return {
      ...quote,
      cost: cheapest?.cost ?? 0,
      estimated_days: cheapest?.estimated_days ?? null,
      free_shipping: (cheapest?.cost ?? 0) === 0,
    };
  }

  /** Converts the costs of an available quote into the market currency. */
  private toResponseMoney(
    quote: ShippingItemsQuote,
    money?: ShippingMoney | null,
  ): void {
    if (!money) return;
    for (const m of quote.methods) m.cost = money.fromBase(m.cost);
  }

  /**
   * The cheapest DELIVERY rate of MANY products for several destinations,
   * each product priced as a cart holding one unit of it: what the product
   * page publishes (storefront shipping-rates read = estimate() per country
   * + cheapestDeliveryRate) computed for a whole catalogue, for the Google
   * feed. Same pricing code as estimate(): quoteResolved() (findZone,
   * quoteZone, mergeProfileQuotes), the same money conversion and the same
   * cheapestDeliveryRate rule.
   *
   * Queries: at most 3 whatever the number of products and countries (the
   * default profiles of the providers and of the creators that some product
   * falls back to, then the profiles with zones and methods). Pricing is in
   * memory, memoised per (profile, country, base subtotal).
   *
   * A default profile is picked oldest first when an owner has several
   * flagged (setDefaultProfile keeps one); the checkout's findFirst has no
   * order, so only such inconsistent data could make the two differ.
   */
  async deliveryRatesForProducts(input: {
    products: DeliveryRateProduct[];
    countries: string[];
    locale?: string | null;
    money?: ShippingMoney | null;
  }): Promise<Map<string, ProductDeliveryRates>> {
    const out = new Map<string, ProductDeliveryRates>();
    const { products, countries, money } = input;
    if (products.length === 0) return out;

    const shippable = products.filter((p) => lineRequiresShipping(p));
    const sources = new Map(
      shippable.map((p) => [p.id, shippingProfileSource(p)] as const),
    );
    const ownersOf = (kind: 'provider' | 'creator') => [
      ...new Set(
        [...sources.values()].flatMap((s) =>
          s && s.kind === kind ? [s.ownerId] : [],
        ),
      ),
    ];
    const providerIds = ownersOf('provider');
    const creatorIds = ownersOf('creator');
    const defaultsOrderBy: Prisma.ShippingProfileOrderByWithRelationInput[] = [
      { created_at: 'asc' },
      { id: 'asc' },
    ];
    const [providerDefaults, creatorDefaults] = await Promise.all([
      providerIds.length
        ? this.prisma.shippingProfile.findMany({
            where: { provider_id: { in: providerIds }, is_default: true },
            select: { id: true, provider_id: true },
            orderBy: defaultsOrderBy,
          })
        : [],
      creatorIds.length
        ? this.prisma.shippingProfile.findMany({
            where: { creator_id: { in: creatorIds }, is_default: true },
            select: { id: true, creator_id: true },
            orderBy: defaultsOrderBy,
          })
        : [],
    ]);
    const defaultOf = { provider: new Map(), creator: new Map() } as Record<
      'provider' | 'creator',
      Map<string, string>
    >;
    for (const row of providerDefaults) {
      if (row.provider_id && !defaultOf.provider.has(row.provider_id)) {
        defaultOf.provider.set(row.provider_id, row.id);
      }
    }
    for (const row of creatorDefaults) {
      if (row.creator_id && !defaultOf.creator.has(row.creator_id)) {
        defaultOf.creator.set(row.creator_id, row.id);
      }
    }
    const profileIdOf = new Map<string, string | null>();
    for (const [productId, source] of sources) {
      profileIdOf.set(
        productId,
        !source
          ? null
          : source.kind === 'own'
            ? source.profileId
            : (defaultOf[source.kind].get(source.ownerId) ?? null),
      );
    }
    const wantedIds = [
      ...new Set([...profileIdOf.values()].filter((id): id is string => !!id)),
    ];
    const profiles = wantedIds.length
      ? await this.prisma.shippingProfile.findMany({
          where: { id: { in: wantedIds } },
          include: zonesInclude,
        })
      : [];
    const profileById = new Map(profiles.map((p) => [p.id, p]));

    const memo = new Map<string, DeliveryRateOutcome>();
    for (const product of products) {
      if (!lineRequiresShipping(product)) {
        out.set(product.id, { requires_shipping: false, rates: [] });
        continue;
      }
      const profileId = profileIdOf.get(product.id) ?? null;
      const profile = profileId ? profileById.get(profileId) : undefined;
      const resolved: ResolvedQuoteProfiles = {
        requiresShipping: true,
        profileIds: profileId ? [profileId] : [],
        profiles: profile ? [profile] : [],
      };
      const subtotalBase = money
        ? money.toBase(product.subtotal)
        : product.subtotal;
      const rates: ProductDeliveryRateWithService[] = [];
      for (const country of countries) {
        const key = `${profileId ?? ''}|${country}|${subtotalBase}`;
        let outcome = memo.get(key);
        if (!outcome) {
          const quote = this.quoteResolved(resolved, {
            country_code: country,
            item_count: 1,
            subtotal: subtotalBase,
            locale: input.locale ?? undefined,
          });
          if (quote.available) this.toResponseMoney(quote, money);
          outcome = cheapestDeliveryRate(quote, country);
          memo.set(key, outcome);
        }
        if (outcome.kind === 'rate') {
          rates.push({ ...outcome.rate, service: outcome.service });
        }
      }
      out.set(product.id, { requires_shipping: true, rates });
    }
    return out;
  }

  /** `POST /shipping/calculate`: one profile, the legacy shape plus `methods`. */
  async calculate(dto: CalculateShippingDto) {
    const profile = await this.prisma.shippingProfile.findUnique({
      where: { id: dto.profile_id },
      include: zonesInclude,
    });

    if (!profile)
      throw new NotFoundException({
        code: 'SHIPPING_PROFILE_NOT_FOUND',
        message: 'Shipping profile not found',
      });

    const zone = this.findZone(profile.zones, dto.country_code);
    if (!zone) {
      return { available: false, message: SHIPPING_UNAVAILABLE };
    }

    const methods = this.mergeProfileQuotes([
      this.quoteZone(zone, dto.item_count, dto.subtotal, dto.locale),
    ]);
    const cheapest = cheapestOf(methods);
    if (!cheapest) {
      return { available: false, message: SHIPPING_UNAVAILABLE };
    }

    return {
      available: true,
      zone_name: zone.name,
      cost: cheapest.cost,
      estimated_days: cheapest.estimated_days,
      free_shipping: cheapest.cost === 0,
      methods,
    };
  }
}
