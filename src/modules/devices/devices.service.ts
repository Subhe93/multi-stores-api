import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { RegisterDeviceDto } from './dto/device.dto';

/** What the app gets back: its own row, never another account's data. */
const deviceSelect = {
  id: true,
  expo_push_token: true,
  platform: true,
  locale: true,
  created_at: true,
  last_seen_at: true,
} as const;

/** Push devices (Expo tokens) of the ShopsDoor Orders app (M191). */
@Injectable()
export class DevicesService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Registers the phone or refreshes a known token. The token is unique, so
   * a token that belonged to another account is re-bound to the caller: a
   * phone that signs in with another account stops receiving the previous
   * account's pushes.
   */
  register(userId: string, dto: RegisterDeviceDto) {
    return this.prisma.pushDevice.upsert({
      where: { expo_push_token: dto.expo_push_token },
      create: {
        user_id: userId,
        expo_push_token: dto.expo_push_token,
        platform: dto.platform,
        locale: dto.locale,
      },
      update: {
        user_id: userId,
        platform: dto.platform,
        locale: dto.locale,
        last_seen_at: new Date(),
      },
      select: deviceSelect,
    });
  }

  /**
   * Sign-out: removes the token only when it belongs to the caller.
   * Idempotent, and a token of another account is left untouched (the
   * answer is the same either way, so it reveals nothing).
   */
  async remove(userId: string, token: string): Promise<void> {
    await this.prisma.pushDevice.deleteMany({
      where: { expo_push_token: token, user_id: userId },
    });
  }
}
