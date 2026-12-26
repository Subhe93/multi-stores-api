import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  OPTIONAL_DEPS_METADATA,
  PARAMTYPES_METADATA,
} from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { PaymentsService } from '../payments/payments.service';
import { KustomService } from '../payments/kustom/kustom.service';
import { DevicesController } from './devices.controller';
import { DevicesService } from './devices.service';
import { OrderPushService } from './order-push.service';

// Dependency injection of the M191 pieces, resolved by Nest itself (the unit
// specs build them by hand): a provider whose constructor token cannot be
// resolved would only fail when the application boots.

@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: {} },
    { provide: ConfigService, useValue: { get: () => undefined } },
  ],
  exports: [PrismaService, ConfigService],
})
class GlobalsStub {}

describe('devices module wiring', () => {
  it('Nest resolves the controller and both services, and the push sender registers its COD hook', async () => {
    const registerNewOrderPush = jest.fn();
    const moduleRef = await Test.createTestingModule({
      imports: [GlobalsStub],
      controllers: [DevicesController],
      providers: [
        DevicesService,
        OrderPushService,
        { provide: OrdersService, useValue: { registerNewOrderPush } },
      ],
    }).compile();
    await moduleRef.init();

    expect(moduleRef.get(DevicesController)).toBeInstanceOf(DevicesController);
    expect(moduleRef.get(DevicesService)).toBeInstanceOf(DevicesService);
    const push = moduleRef.get(OrderPushService);
    expect(push).toBeInstanceOf(OrderPushService);

    // The registered hook sends `new_order` for the order it is given.
    expect(registerNewOrderPush).toHaveBeenCalledTimes(1);
    const hook = (
      registerNewOrderPush.mock.calls[0] as [(id: string) => Promise<unknown>]
    )[0];
    const notifyOrder = jest
      .spyOn(push, 'notifyOrder')
      .mockResolvedValue({ sent: 0, removed: 0 });
    await hook('o1');
    expect(notifyOrder).toHaveBeenCalledWith('o1', 'new_order');
    await moduleRef.close();
  });

  it('the push sender also resolves without OrdersService (optional)', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [GlobalsStub],
      providers: [OrderPushService],
    }).compile();
    await expect(moduleRef.init()).resolves.toBeDefined();
    await moduleRef.close();
  });

  it.each([
    ['PaymentsService', PaymentsService],
    ['KustomService', KustomService],
  ])(
    '%s takes the push sender as its last constructor parameter, optional',
    (_name, target) => {
      const types = Reflect.getMetadata(
        PARAMTYPES_METADATA,
        target,
      ) as unknown[];
      const optional = (Reflect.getMetadata(OPTIONAL_DEPS_METADATA, target) ??
        []) as number[];
      expect(types[types.length - 1]).toBe(OrderPushService);
      expect(optional).toContain(types.length - 1);
    },
  );
});
