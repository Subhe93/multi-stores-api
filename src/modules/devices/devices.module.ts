import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { DevicesController } from './devices.controller';
import { DevicesService } from './devices.service';
import { OrderPushService } from './order-push.service';

// Push devices of the ShopsDoor Orders app (M191) and the order push sender.
// Prisma and Config are global. OrdersModule is imported one way only (it
// never imports this module): OrderPushService registers its new COD order
// push with OrdersService, like the payment providers register their hooks.
// PaymentsModule imports this module for the paid order push; no cycle.
@Module({
  imports: [OrdersModule],
  controllers: [DevicesController],
  providers: [DevicesService, OrderPushService],
  exports: [OrderPushService],
})
export class DevicesModule {}
