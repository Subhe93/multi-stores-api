import type { PrismaService } from '../../prisma/prisma.service';

/**
 * M191: a revoked session must not keep ringing. Called wherever every
 * token of a user is revoked (`User.tokens_valid_after`: password change or
 * reset, suspension, 2FA reset / lock): the user's phones are forgotten, and
 * the ShopsDoor Orders app registers again after the next sign-in.
 *
 * Best effort on purpose: it runs after the revocation itself and never
 * fails or undoes it.
 */
export async function dropPushDevicesOfUser(
  prisma: Pick<PrismaService, 'pushDevice'>,
  userId: string,
): Promise<number> {
  try {
    const result = await prisma.pushDevice.deleteMany({
      where: { user_id: userId },
    });
    return result.count;
  } catch {
    return 0;
  }
}
