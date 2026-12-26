import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ROLES_KEY } from '../../common/decorators';
import { RolesGuard } from '../../common/guards/roles.guard';
import { DevicesController } from './devices.controller';
import { DevicesService } from './devices.service';
import { RegisterDeviceDto } from './dto/device.dto';
import { buildPushPrisma } from './__fixtures__/push-prisma.double';

// M191: push devices of the ShopsDoor Orders app. POST /devices registers or
// re-binds an Expo token, DELETE /devices/:token removes the caller's own
// token only. Staff roles only.

const TOKEN_A = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const TOKEN_B = 'ExpoPushToken[bbbbbbbbbbbbbbbbbbbbbb]';

const dto = (
  token: string,
  rest: Partial<RegisterDeviceDto> = {},
): RegisterDeviceDto => ({
  expo_push_token: token,
  platform: 'android',
  locale: 'sv',
  ...rest,
});

describe('DevicesService.register', () => {
  it('creates the device for the calling user and returns only its own row', async () => {
    const db = buildPushPrisma({});
    const service = new DevicesService(db.asPrisma);
    const row = await service.register('user-a', dto(TOKEN_A));

    expect(row).toEqual({
      id: expect.any(String) as string,
      expo_push_token: TOKEN_A,
      platform: 'android',
      locale: 'sv',
      created_at: expect.any(Date) as Date,
      last_seen_at: expect.any(Date) as Date,
    });
    // No account identifier travels back.
    expect(row).not.toHaveProperty('user_id');
    expect(db.tokensOf('user-a')).toEqual([TOKEN_A]);
  });

  it('a known token is refreshed, not duplicated: locale, platform and last_seen_at', async () => {
    const db = buildPushPrisma({
      devices: [
        {
          user_id: 'user-a',
          expo_push_token: TOKEN_A,
          platform: 'android',
          locale: 'sv',
        },
      ],
    });
    const before = db.devices[0].last_seen_at.getTime();
    const service = new DevicesService(db.asPrisma);
    const row = await service.register(
      'user-a',
      dto(TOKEN_A, { locale: 'ar', platform: 'ios' }),
    );

    expect(db.devices).toHaveLength(1);
    expect(row.locale).toBe('ar');
    expect(row.platform).toBe('ios');
    expect(db.devices[0].last_seen_at.getTime()).toBeGreaterThan(before);
  });

  it('re-binds a token to the account that signs in on the same phone', async () => {
    const db = buildPushPrisma({
      devices: [
        {
          user_id: 'user-a',
          expo_push_token: TOKEN_A,
          platform: 'android',
          locale: 'sv',
        },
      ],
    });
    const service = new DevicesService(db.asPrisma);
    const row = await service.register('user-b', dto(TOKEN_A));

    // One row, now user B's: user A no longer receives pushes on that phone.
    expect(db.devices).toHaveLength(1);
    expect(db.tokensOf('user-a')).toEqual([]);
    expect(db.tokensOf('user-b')).toEqual([TOKEN_A]);
    // The answer never mentions the previous owner.
    expect(JSON.stringify(row)).not.toContain('user-a');
  });
});

describe('DevicesService.remove', () => {
  const seed = () =>
    buildPushPrisma({
      devices: [
        {
          user_id: 'user-a',
          expo_push_token: TOKEN_A,
          platform: 'android',
          locale: 'sv',
        },
        {
          user_id: 'user-b',
          expo_push_token: TOKEN_B,
          platform: 'ios',
          locale: 'en',
        },
      ],
    });

  it('deletes the caller’s own token', async () => {
    const db = seed();
    await new DevicesService(db.asPrisma).remove('user-a', TOKEN_A);
    expect(db.tokensOf('user-a')).toEqual([]);
    expect(db.tokensOf('user-b')).toEqual([TOKEN_B]);
  });

  it('user A cannot delete user B’s token (and gets the same silent answer)', async () => {
    const db = seed();
    await expect(
      new DevicesService(db.asPrisma).remove('user-a', TOKEN_B),
    ).resolves.toBeUndefined();
    expect(db.tokensOf('user-b')).toEqual([TOKEN_B]);
    expect(db.devices).toHaveLength(2);
  });

  it('is idempotent: an unknown token is not an error', async () => {
    const db = seed();
    const service = new DevicesService(db.asPrisma);
    await expect(
      service.remove('user-a', 'ExponentPushToken[unknown]'),
    ).resolves.toBeUndefined();
    await service.remove('user-a', TOKEN_A);
    await expect(service.remove('user-a', TOKEN_A)).resolves.toBeUndefined();
    expect(db.devices).toHaveLength(1);
  });
});

describe('DevicesController', () => {
  it('passes the JWT user id, never a body value, to the service', async () => {
    const service = {
      register: jest.fn(() => Promise.resolve({ id: 'd1' })),
      remove: jest.fn(() => Promise.resolve()),
    };
    const controller = new DevicesController(
      service as unknown as DevicesService,
    );
    await controller.register('user-a', dto(TOKEN_A));
    expect(service.register).toHaveBeenCalledWith('user-a', dto(TOKEN_A));
    await expect(controller.remove('user-a', TOKEN_A)).resolves.toBeUndefined();
    expect(service.remove).toHaveBeenCalledWith('user-a', TOKEN_A);
  });

  it('is open to CREATOR / ADMIN / PROVIDER and refuses CUSTOMER', () => {
    const reflector = new Reflector();
    expect(reflector.get<UserRole[]>(ROLES_KEY, DevicesController)).toEqual([
      UserRole.CREATOR,
      UserRole.ADMIN,
      UserRole.PROVIDER,
    ]);

    const guard = new RolesGuard(reflector);
    const contextFor = (role: UserRole) =>
      ({
        // eslint-disable-next-line @typescript-eslint/unbound-method
        getHandler: () => DevicesController.prototype.register,
        getClass: () => DevicesController,
        switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
      }) as unknown as ExecutionContext;
    expect(guard.canActivate(contextFor(UserRole.CREATOR))).toBe(true);
    expect(guard.canActivate(contextFor(UserRole.ADMIN))).toBe(true);
    expect(guard.canActivate(contextFor(UserRole.PROVIDER))).toBe(true);
    expect(guard.canActivate(contextFor(UserRole.CUSTOMER))).toBe(false);
  });

  it('both guards are on the controller (JWT first, then roles)', () => {
    const guards = Reflect.getMetadata(
      '__guards__',
      DevicesController,
    ) as unknown[];
    expect(guards).toHaveLength(2);
    expect(guards[1]).toBe(RolesGuard);
  });
});

describe('RegisterDeviceDto', () => {
  // Same options as the global ValidationPipe (main.ts).
  async function errorsFor(body: Record<string, unknown>): Promise<string[]> {
    const errors = await validate(plainToInstance(RegisterDeviceDto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    return errors.map((e) => e.property).sort();
  }
  const valid = { expo_push_token: TOKEN_A, platform: 'android', locale: 'ar' };

  it('accepts both Expo token forms, both platforms and the three languages', async () => {
    expect(await errorsFor(valid)).toEqual([]);
    expect(
      await errorsFor({
        expo_push_token: TOKEN_B,
        platform: 'ios',
        locale: 'en',
      }),
    ).toEqual([]);
    expect(await errorsFor({ ...valid, locale: 'sv' })).toEqual([]);
  });

  it('refuses anything that is not an Expo push token', async () => {
    for (const token of [
      '',
      'abc',
      'ExponentPushToken[]',
      'ExponentPushToken[abc] extra',
      'fcm:AAAA-raw-device-token',
      `ExponentPushToken[${'a'.repeat(300)}]`,
      42,
      undefined,
    ]) {
      expect(await errorsFor({ ...valid, expo_push_token: token })).toEqual([
        'expo_push_token',
      ]);
    }
  });

  it('refuses an unknown platform, an unknown locale and extra fields', async () => {
    expect(await errorsFor({ ...valid, platform: 'web' })).toEqual([
      'platform',
    ]);
    expect(await errorsFor({ ...valid, locale: 'de' })).toEqual(['locale']);
    // A client can never name the account the device is bound to.
    expect(await errorsFor({ ...valid, user_id: 'user-b' })).toEqual([
      'user_id',
    ]);
  });
});
