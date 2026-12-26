import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { UserRole } from '@prisma/client';
import { CurrentUser, Roles } from '../../common/decorators';
import { RolesGuard } from '../../common/guards/roles.guard';
import { DevicesService } from './devices.service';
import { RegisterDeviceDto } from './dto/device.dto';

/**
 * Push devices of the ShopsDoor Orders app. Staff accounts only: a
 * storefront customer (CUSTOMER) is refused by the roles guard. The user
 * always comes from the JWT, never from the request.
 */
@Controller('devices')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(UserRole.CREATOR, UserRole.ADMIN, UserRole.PROVIDER)
export class DevicesController {
  constructor(private readonly devices: DevicesService) {}

  @Post()
  register(@CurrentUser('id') userId: string, @Body() dto: RegisterDeviceDto) {
    return this.devices.register(userId, dto);
  }

  @Delete(':token')
  @HttpCode(204)
  async remove(
    @CurrentUser('id') userId: string,
    @Param('token') token: string,
  ): Promise<void> {
    await this.devices.remove(userId, token);
  }
}
