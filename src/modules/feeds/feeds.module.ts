import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { MarketsModule } from '../markets/markets.module';
import { TaxesModule } from '../taxes/taxes.module';
import { ShippingModule } from '../shipping/shipping.module';
import { FeedsController, FeedsPublicController } from './feeds.controller';
import { FeedsService } from './feeds.service';

// Feeds app (M5.6): Google Merchant / Meta catalog feeds. Depends only on
// the global Prisma / StoreApps modules plus Markets (pricing, context) and
// Taxes (gross prices) and Shipping (the g:shipping cost and delivery days,
// the same computation as the product page); none of them imports anything
// of this module (no cycle).
@Module({
  imports: [ConfigModule, MarketsModule, TaxesModule, ShippingModule],
  controllers: [FeedsPublicController, FeedsController],
  providers: [FeedsService],
  exports: [FeedsService],
})
export class FeedsModule {}
