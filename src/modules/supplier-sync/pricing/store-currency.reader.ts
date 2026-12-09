import { Injectable } from '@nestjs/common';
import { resolveStoreCurrency } from '../../../common/money/currency.util';
import { PrismaService } from '../../../prisma/prisma.service';

/** What the price routes need of the store row. */
export interface StorePriceFacts {
  /** The creator the store's products belong to. */
  creator_id: string;
  /** The currency the store sells in, upper case ('SEK'). */
  currency: string;
}

/**
 * The currency a store's sale prices are in (PHASE3-DESIGN 7.9, 20 item 7):
 * the store's own currency when it is an independent store with a supported
 * one, else the platform default. The same rule an order of the store is
 * priced by (`resolveStoreCurrency`), so a price run and the checkout can
 * never disagree about the currency.
 *
 * Two reads, no write: the store row and the platform row.
 */
@Injectable()
export class StoreCurrencyReader {
  constructor(private readonly prisma: PrismaService) {}

  /** Null when the store row is gone. */
  async read(storeId: string): Promise<StorePriceFacts | null> {
    const [store, platform] = await Promise.all([
      this.prisma.store.findUnique({
        where: { id: storeId },
        select: { creator_id: true, store_type: true, currency: true },
      }),
      this.prisma.platformConfig.findFirst({
        select: { default_currency: true },
      }),
    ]);
    if (!store) return null;
    return {
      creator_id: store.creator_id,
      currency: resolveStoreCurrency(store, platform?.default_currency),
    };
  }
}
