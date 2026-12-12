import { CustomProductsService } from './custom-products.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RedirectsService } from '../redirects/redirects.service';

// M183 C5: approving / rejecting a custom product that no longer waits for
// review answers a coded error (the dashboard translates
// errors.CUSTOM_PRODUCT_NOT_PENDING_REVIEW), never a raw status text.

function setup(status: string) {
  const prisma = {
    customProduct: { update: jest.fn() },
  };
  const svc = new CustomProductsService(
    prisma as unknown as PrismaService,
    {} as never,
    {} as unknown as RedirectsService,
  );
  const internals = svc as unknown as Record<string, unknown>;
  internals.assertProviderOwnsBase = jest.fn(() =>
    Promise.resolve({
      id: 'cp1',
      status,
      creator_id: 'c1',
      creator: { user_id: 'u-creator' },
      translations: [],
    }),
  );
  return { svc, prisma };
}

describe('custom product review codes (M183)', () => {
  it.each(['PUBLISHED', 'REJECTED', 'DRAFT'])(
    'approve of a %s product: 400 CUSTOM_PRODUCT_NOT_PENDING_REVIEW, nothing written',
    async (status) => {
      const { svc, prisma } = setup(status);
      await expect(svc.approve('cp1', 'prov-user')).rejects.toMatchObject({
        status: 400,
        response: { code: 'CUSTOM_PRODUCT_NOT_PENDING_REVIEW' },
      });
      expect(prisma.customProduct.update).not.toHaveBeenCalled();
    },
  );

  it.each(['PUBLISHED', 'REJECTED', 'DRAFT'])(
    'reject of a %s product: 400 CUSTOM_PRODUCT_NOT_PENDING_REVIEW, nothing written',
    async (status) => {
      const { svc, prisma } = setup(status);
      await expect(
        svc.reject('cp1', 'prov-user', 'Blurry print'),
      ).rejects.toMatchObject({
        status: 400,
        response: { code: 'CUSTOM_PRODUCT_NOT_PENDING_REVIEW' },
      });
      expect(prisma.customProduct.update).not.toHaveBeenCalled();
    },
  );

  it('the error message carries no product status', async () => {
    const { svc } = setup('PUBLISHED');
    const err = await svc.approve('cp1', 'prov-user').catch((e: unknown) => e);
    expect(
      JSON.stringify((err as { response: unknown }).response),
    ).not.toContain('PUBLISHED');
  });
});
