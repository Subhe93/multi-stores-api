import { UserRole } from '@prisma/client';
import { ProductsService } from './products.service';
import type { PrismaService } from '../../prisma/prisma.service';

// Product description / short_description are rendered on the storefront as
// HTML, so create() and update() must store the sanitized value.

type Row = Record<string, unknown>;

const XSS =
  '<p>ok</p><script>alert(1)</script><img src="x" onerror="alert(2)">';
const CLEAN = '<p>ok</p><img src="x" />';

function setup(
  owner: { creator_id: string | null; provider_id?: string | null } = {
    creator_id: 'c1',
  },
) {
  const createMany = jest.fn();
  const productCreate = jest.fn((args: { data: Row }) =>
    Promise.resolve({ id: 'p1', ...args.data }),
  );
  const prisma = {
    creator: { findUnique: jest.fn(() => Promise.resolve({ id: 'c1' })) },
    provider: { findUnique: jest.fn(() => Promise.resolve({ id: 'pr1' })) },
    product: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          id: 'p1',
          ...owner,
          variant_option_config: null,
        }),
      ),
      create: productCreate,
      update: jest.fn(),
    },
    productTranslation: {
      findMany: jest.fn(() => Promise.resolve([])),
      findFirst: jest.fn(() => Promise.resolve(null)),
      deleteMany: jest.fn(),
      createMany,
    },
    // WP slug rule: store content locale + uniqueness lookups.
    store: { findUnique: jest.fn(() => Promise.resolve(null)) },
    customProductTranslation: {
      findFirst: jest.fn(() => Promise.resolve(null)),
      findMany: jest.fn(() => Promise.resolve([])),
    },
  };
  const svc = new ProductsService(
    prisma as unknown as PrismaService,
    {} as never,
    {} as never,
    {} as never,
  );
  const internals = svc as unknown as Record<string, unknown>;
  internals.checkOwnership = jest.fn(() => Promise.resolve());
  internals.assertTaxClassAllowed = jest.fn(() => Promise.resolve());
  internals.assertShippingProfileAllowed = jest.fn(() => Promise.resolve());
  internals.syncVariantsAndImages = jest.fn(() => Promise.resolve());
  internals.revalidateForCreator = jest.fn(() => Promise.resolve());
  // Provider products revalidate the stores that sell them.
  internals.revalidation = {
    revalidateStoresByBaseProductId: jest.fn(() => Promise.resolve()),
  };
  internals.findById = jest.fn((id: string) => Promise.resolve({ id }));
  return { svc, productCreate, createMany };
}

describe('ProductsService HTML sanitizing on write', () => {
  it('update() stores sanitized description and short_description', async () => {
    const { svc, createMany } = setup();
    await svc.update('p1', 'u', UserRole.CREATOR, {
      translations: [
        {
          locale: 'en',
          title: 'T',
          slug: 's',
          description: XSS,
          short_description: '<b onclick="x()">s</b>',
        },
      ],
    });
    const rows = (createMany.mock.calls[0] as unknown as [{ data: Row[] }])[0]
      .data;
    expect(rows[0].description).toBe(CLEAN);
    expect(rows[0].short_description).toBe('<b>s</b>');
  });

  it('create() stores sanitized translations', async () => {
    const { svc, productCreate } = setup();
    await svc.create('u', UserRole.CREATOR, {
      category_id: 'cat',
      product_type: 'PHYSICAL',
      base_price: 10,
      translations: [{ locale: 'en', title: 'T', slug: 's', description: XSS }],
    } as never);
    const data = productCreate.mock.calls[0][0].data as {
      translations: { create: Row[] };
    };
    expect(data.translations.create[0].description).toBe(CLEAN);
  });

  // M176 media profiles: the description of a creator product keeps embeds
  // and uploaded video (rendered through RichHtml); short_description is
  // rendered raw and never does; a provider product gets images only.
  const YT = 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ';
  const IMG =
    '<img class="rte-img rte-size-50" src="/uploads/content/3d1f0c52-7a6b-4e0d-9c1a-5b2e8f7a6c4d.webp" alt="x" width="8" height="8" loading="lazy" decoding="async" />';
  const EMBED = `<iframe src="${YT}" width="560" height="315" allowfullscreen></iframe>`;
  const VIDEO =
    '<video class="rte-video" src="/uploads/content/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.mp4" controls preload="metadata" playsinline></video>';
  const MEDIA = `<p>x</p>${IMG}${EMBED}${VIDEO}`;

  const updatedRow = async (
    owner: { creator_id: string | null; provider_id?: string | null },
    role: UserRole,
  ) => {
    const { svc, createMany } = setup(owner);
    await svc.update('p1', 'u', role, {
      translations: [
        {
          locale: 'en',
          title: 'T',
          slug: 's',
          description: MEDIA,
          short_description: MEDIA,
        },
      ],
    });
    return (createMany.mock.calls[0] as unknown as [{ data: Row[] }])[0]
      .data[0];
  };

  it('update(): a creator product keeps image, embed and video in the description only', async () => {
    const row = await updatedRow({ creator_id: 'c1' }, UserRole.CREATOR);
    expect(row.description).toBe(MEDIA);
    expect(row.short_description).toBe(`<p>x</p>${IMG}`);
  });

  it('update(): a provider product keeps the image and loses embed and video', async () => {
    const row = await updatedRow(
      { creator_id: null, provider_id: 'pr1' },
      UserRole.PROVIDER,
    );
    expect(row.description).toBe(`<p>x</p>${IMG}`);
    expect(row.short_description).toBe(`<p>x</p>${IMG}`);
    // An admin editing the provider's product does not change the profile.
    const byAdmin = await updatedRow(
      { creator_id: null, provider_id: 'pr1' },
      UserRole.ADMIN,
    );
    expect(byAdmin.description).toBe(`<p>x</p>${IMG}`);
  });

  it('create(): the profile follows the role that owns the new product', async () => {
    const dto = {
      category_id: 'cat',
      product_type: 'PHYSICAL',
      base_price: 10,
      translations: [
        { locale: 'en', title: 'T', slug: 's', description: MEDIA },
      ],
    } as never;
    const descriptionOf = (create: jest.Mock) =>
      (
        (create.mock.calls[0] as unknown as [{ data: Row }])[0].data as {
          translations: { create: Row[] };
        }
      ).translations.create[0].description;

    const creator = setup();
    await creator.svc.create('u', UserRole.CREATOR, dto);
    expect(descriptionOf(creator.productCreate)).toBe(MEDIA);

    const provider = setup();
    await provider.svc.create('u', UserRole.PROVIDER, dto);
    expect(descriptionOf(provider.productCreate)).toBe(`<p>x</p>${IMG}`);
  });
});
