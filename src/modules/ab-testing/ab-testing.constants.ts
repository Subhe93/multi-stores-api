import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { AB_TESTING_APP_KEY } from '@multi-stores/core/ab-testing';

/** Store app key of the feature (M181). */
export const AB_APP_KEY = AB_TESTING_APP_KEY;

/** Events the public beacon accepts. */
export const AB_EVENTS = [
  'visitor',
  'add_to_cart',
  'checkout_started',
  'target_missing',
  'js_error',
] as const;
export type AbEvent = (typeof AB_EVENTS)[number];

/** Counter column of AbExperimentDaily each event increments. */
export const AB_EVENT_COLUMN = {
  visitor: 'visitors',
  add_to_cart: 'add_to_cart',
  checkout_started: 'checkout_started',
  target_missing: 'target_missing',
  js_error: 'js_errors',
} as const satisfies Record<AbEvent, string>;

/** Beacon: requests per minute from one IP (route throttle). */
export const AB_BEACON_LIMIT_PER_MINUTE = 60;
/** Beacon: new visitors one IP may add to one experiment per hour. */
export const AB_NEW_VISITORS_PER_IP_HOUR = 30;
/** Beacon: new visitors one experiment accepts per UTC day. */
export const AB_DAILY_VISITOR_CAP = 50_000;
/** Beacon: how long an experiment lookup is kept in memory. */
export const AB_EXPERIMENT_CACHE_TTL_MS = 30_000;

/** Results: a warning signal needs this many reports ... */
export const AB_WARNING_MIN_SIGNALS = 5;
/** ... and more than this share of the variant's visitors. */
export const AB_WARNING_MIN_SHARE = 0.05;
/** Results: uncounted paid orders re-checked per read (self-heal). */
export const AB_RECONCILE_LIMIT = 200;
/** Results: uncounted attributions the self-heal reads per query ... */
export const AB_RECONCILE_PAGE = 500;
/** ... and how many such pages one read scans at most (5000 rows). */
export const AB_RECONCILE_SCAN_PAGES = 10;
/** Results: an attribution younger than this is left to its own hook. */
export const AB_RECONCILE_MIN_AGE_MS = 60_000;

/** Retention: visitor rows are kept this long after the experiment ended. */
export const AB_VISITOR_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Retention: attributions that never got paid are kept this long. */
export const AB_UNCOUNTED_ATTRIBUTION_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
export const AB_RETENTION_KEY = 'ab-testing';

export const AB_NAME_MAX = 120;
export const AB_NOTES_MAX = 1000;

/** Coded errors of the feature (the dashboard translates `code`). */
export const abErrors = {
  experimentNotFound: () =>
    new NotFoundException({
      code: 'AB_EXPERIMENT_NOT_FOUND',
      message: 'Experiment not found',
    }),
  storeNotFound: () =>
    new NotFoundException({
      code: 'STORE_NOT_FOUND',
      message: 'Store not found',
    }),
  appNotAvailable: () =>
    new ForbiddenException({
      code: 'STORE_APP_NOT_AVAILABLE',
      message: 'This app has not been made available for the store.',
    }),
  ownerIndependentOnly: () =>
    new ForbiddenException({
      code: 'AB_OWNER_INDEPENDENT_ONLY',
      message:
        'Only the owner of an independent store manages A/B experiments; on a marketplace store the platform runs them.',
    }),
  invalidTransition: (from: string, action: string) =>
    new ConflictException({
      code: 'AB_INVALID_TRANSITION',
      message: `The experiment cannot ${action} while it is ${from}.`,
      from,
      action,
    }),
  statusForbidsEdit: (status: string, field: string) =>
    new ConflictException({
      code: 'AB_STATUS_FORBIDS_EDIT',
      message: `"${field}" cannot be changed while the experiment is ${status}.`,
      status,
      field,
    }),
  noProducts: () =>
    new ConflictException({
      code: 'AB_NO_PRODUCTS',
      message: 'Pick at least one product first.',
    }),
  noCode: () =>
    new ConflictException({
      code: 'AB_NO_CODE',
      message: 'Variant B has no CSS and no JS.',
    }),
  appNotEnabled: () =>
    new ConflictException({
      code: 'AB_APP_NOT_ENABLED',
      message:
        'The A/B experiments app is not available and enabled for the store.',
    }),
  productBusy: (extra: {
    product_id?: string;
    experiment_id?: string;
    experiment_name?: string;
  }) =>
    new ConflictException({
      code: 'AB_PRODUCT_BUSY',
      message: 'A product already belongs to another running experiment.',
      ...extra,
    }),
  productInvalid: (productId: string) =>
    new BadRequestException({
      code: 'AB_PRODUCT_INVALID',
      message:
        'A product does not exist, is not a product of this store, or is listed twice.',
      product_id: productId,
    }),
  tooManyProducts: (max: number) =>
    new BadRequestException({
      code: 'AB_TOO_MANY_PRODUCTS',
      message: `An experiment can target at most ${max} products.`,
      max,
    }),
  nameInvalid: () =>
    new BadRequestException({
      code: 'AB_NAME_INVALID',
      message: `The name must have 1 to ${AB_NAME_MAX} characters.`,
      max: AB_NAME_MAX,
    }),
  notesTooLong: () =>
    new BadRequestException({
      code: 'AB_NOTES_TOO_LONG',
      message: `The notes can have at most ${AB_NOTES_MAX} characters.`,
      max: AB_NOTES_MAX,
    }),
  splitInvalid: () =>
    new BadRequestException({
      code: 'AB_SPLIT_INVALID',
      message: 'The split must be a whole number from 1 to 99.',
    }),
  code: (
    code: 'AB_CODE_TOO_LARGE' | 'AB_CSS_FORBIDDEN' | 'AB_JS_FORBIDDEN',
    field: 'css' | 'js',
    max: number,
  ) =>
    new BadRequestException({
      code,
      message:
        code === 'AB_CODE_TOO_LARGE'
          ? `The ${field} box is larger than ${max} bytes.`
          : `The ${field} box contains a forbidden token.`,
      field,
      ...(code === 'AB_CODE_TOO_LARGE' ? { max } : {}),
    }),
  settingsInvalid: (message: string) =>
    new BadRequestException({
      code: 'STORE_APP_SETTINGS_INVALID',
      message,
    }),
};
