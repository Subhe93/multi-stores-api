import { IsIn, IsOptional, IsUUID, Matches } from 'class-validator';
import { AB_VID_RE } from '@multi-stores/core/ab-testing';
import { AB_EVENTS, type AbEvent } from '../ab-testing.constants';

/**
 * POST /storefront/:slug/ab/events. The body never states a variant: the
 * server computes it from `vid`.
 */
export class AbBeaconDto {
  @IsUUID()
  experiment_id: string;

  @Matches(AB_VID_RE)
  vid: string;

  @IsIn(AB_EVENTS)
  event: AbEvent;

  // Needed for add_to_cart and checkout_started (checked by the service: a
  // missing or foreign product is ignored, never an error).
  @IsOptional()
  @IsUUID()
  product_id?: string;
}
