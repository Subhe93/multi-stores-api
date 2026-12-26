import { buildPushPrisma } from './__fixtures__/push-prisma.double';
import { dropPushDevicesOfUser } from './push-device-cleanup';

// M191: wherever every token of a user is revoked (password change / reset,
// suspension, 2FA reset or lock) the user's phones are forgotten too, so a
// signed-out phone stops showing order pushes.

const device = (user_id: string, expo_push_token: string) => ({
  user_id,
  expo_push_token,
  platform: 'android',
  locale: 'en',
});

describe('dropPushDevicesOfUser', () => {
  it('deletes every device of that user and nobody else', async () => {
    const db = buildPushPrisma({
      devices: [
        device('u1', 'ExponentPushToken[u1-a]'),
        device('u1', 'ExponentPushToken[u1-b]'),
        device('u2', 'ExponentPushToken[u2-a]'),
      ],
    });
    await expect(dropPushDevicesOfUser(db.asPrisma, 'u1')).resolves.toBe(2);
    expect(db.tokensOf('u1')).toEqual([]);
    expect(db.tokensOf('u2')).toEqual(['ExponentPushToken[u2-a]']);
  });

  it('never throws: a database error must not undo the revocation', async () => {
    const db = buildPushPrisma({
      devices: [device('u1', 'ExponentPushToken[x]')],
    });
    db.prisma.pushDevice.deleteMany.mockImplementation(() =>
      Promise.reject(new Error('db down')),
    );
    await expect(dropPushDevicesOfUser(db.asPrisma, 'u1')).resolves.toBe(0);
  });

  it('never throws on a client without the table (lean unit wiring)', async () => {
    await expect(dropPushDevicesOfUser({} as never, 'u1')).resolves.toBe(0);
  });
});
