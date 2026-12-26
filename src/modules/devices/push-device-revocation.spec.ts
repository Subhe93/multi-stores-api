import { UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import type { ConfigService } from '@nestjs/config';
import { AuthService } from '../auth/auth.service';
import type { AccountLinksService } from '../auth/account-links.service';
import type { AccountCredentialsService } from '../auth/account-credentials.service';
import type { MagicLinkService } from '../auth/magic-link.service';
import type { MailService } from '../mail/mail.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { TwoFactorService } from '../security/two-factor.service';
import { UsersService } from '../users/users.service';

// M191: every place that revokes all tokens of a user
// (User.tokens_valid_after) also deletes the user's push devices, so a phone
// whose session was revoked (lost phone, password change from the
// dashboard, suspension) stops showing order numbers on its lock screen.

// Real bcrypt (cost 12 in the services): generous under a loaded full run.
jest.setTimeout(30_000);

function buildPrisma() {
  const user = {
    id: 'u1',
    email: 'owner@x.se',
    role: UserRole.CREATOR,
    status: 'ACTIVE',
    store_id: null,
    password_hash: bcrypt.hashSync('Current-pw1', 4),
    tokens_valid_after: null as Date | null,
  };
  return {
    user: {
      findUnique: jest.fn(() => Promise.resolve({ ...user })),
      update: jest.fn(({ data }: { data: Record<string, unknown> }) => {
        Object.assign(user, data);
        return Promise.resolve({ ...user });
      }),
    },
    session: {
      findUnique: jest.fn(() =>
        Promise.resolve({ expires_at: new Date(Date.now() + 60_000) }),
      ),
      deleteMany: jest.fn(() => Promise.resolve({ count: 0 })),
    },
    pushDevice: {
      deleteMany: jest.fn(() => Promise.resolve({ count: 1 })),
    },
  };
}

const magicLinks = () =>
  ({
    invalidateForUser: jest.fn(() => Promise.resolve()),
  }) as unknown as MagicLinkService;

function buildAuth() {
  const prisma = buildPrisma();
  const env: Record<string, string> = {
    JWT_SECRET: 'access-secret',
    JWT_REFRESH_SECRET: 'refresh-secret',
    JWT_EXPIRES_IN: '15m',
    JWT_REFRESH_EXPIRES_IN: '7d',
  };
  const jwt = new JwtService({});
  const service = new AuthService(
    prisma as unknown as PrismaService,
    jwt,
    { get: (k: string) => env[k] } as unknown as ConfigService,
    {} as MailService,
    magicLinks(),
    {} as AccountLinksService,
    {} as AccountCredentialsService,
    {} as TwoFactorService,
  );
  return { prisma, service, jwt };
}

function buildUsers() {
  const prisma = buildPrisma();
  const service = new UsersService(
    prisma as unknown as PrismaService,
    magicLinks(),
    {} as AccountCredentialsService,
    {} as AccountLinksService,
  );
  return { prisma, service };
}

const onlyUser = { where: { user_id: 'u1' } };

describe('push devices are dropped when the sessions of a user are revoked', () => {
  it('change-password', async () => {
    const t = buildAuth();
    await t.service.changePassword('u1', 'Current-pw1', 'New-password-1');
    expect(t.prisma.pushDevice.deleteMany).toHaveBeenCalledTimes(1);
    expect(t.prisma.pushDevice.deleteMany).toHaveBeenCalledWith(onlyUser);
  });

  it('a wrong current password changes nothing', async () => {
    const t = buildAuth();
    await expect(
      t.service.changePassword('u1', 'wrong', 'New-password-1'),
    ).rejects.toBeDefined();
    expect(t.prisma.pushDevice.deleteMany).not.toHaveBeenCalled();
  });

  it('reset-password (mailed link)', async () => {
    const t = buildAuth();
    t.jwt.verifyAsync = jest.fn(() =>
      Promise.resolve({ sub: 'u1', type: 'password_reset' }),
    ) as never;
    await t.service.resetPassword('reset-token', 'New-password-1');
    expect(t.prisma.pushDevice.deleteMany).toHaveBeenCalledWith(onlyUser);
  });

  it('a failing device cleanup never fails the password change', async () => {
    const t = buildAuth();
    t.prisma.pushDevice.deleteMany.mockImplementation(() =>
      Promise.reject(new Error('db down')),
    );
    await expect(
      t.service.changePassword('u1', 'Current-pw1', 'New-password-1'),
    ).resolves.toMatchObject({ access_token: expect.any(String) as string });
  });

  it('admin: a non-ACTIVE status drops them, ACTIVE does not', async () => {
    const t = buildUsers();
    await t.service.updateStatus('u1', 'ACTIVE');
    expect(t.prisma.pushDevice.deleteMany).not.toHaveBeenCalled();
    await t.service.updateStatus('u1', 'SUSPENDED');
    expect(t.prisma.pushDevice.deleteMany).toHaveBeenCalledWith(onlyUser);
  });

  it('admin: password reset', async () => {
    const t = buildUsers();
    await t.service.resetPassword('u1', 'New-password-1');
    expect(t.prisma.pushDevice.deleteMany).toHaveBeenCalledWith(onlyUser);
  });
});
