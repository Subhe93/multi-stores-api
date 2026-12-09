import { Injectable } from '@nestjs/common';
import { PriceResolver, type ModelPrice } from './apply.types';

/**
 * The price seam of phase 2: no price is known. It reads nothing (no ledger
 * column, no setting) and answers an empty map, which the executor reads as
 * NO_MODEL_PRICE for every model: amounts of zero, nothing hidden, nothing
 * ready to publish. Phase 3 binds the real resolver in its place.
 */
@Injectable()
export class NoPriceResolver extends PriceResolver {
  resolve(): Promise<Map<string, ModelPrice>> {
    return Promise.resolve(new Map<string, ModelPrice>());
  }
}
