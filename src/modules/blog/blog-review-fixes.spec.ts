import {
  IDS,
  buildBlog,
  postDto,
  tr,
  type BlogWorld,
} from './testing/blog-harness.mockspec';

// M184 review fixes: a slug that starts to be served again must release the
// old SLUG_CHANGE / removal redirects from its paths, otherwise the proxy
// (redirects before routing) keeps sending visitors away from it.

const DAY = 86_400_000;

/** Every path passed to releaseLivePaths so far, flattened. */
const released = (w: BlogWorld): string[] =>
  w.redirects.releaseLivePaths.mock.calls.flatMap((c) => c[1] as string[]);

describe('M184 review: released paths', () => {
  let w: BlogWorld;
  beforeEach(() => {
    w = buildBlog();
  });

  it('category create and rename release their archive paths', async () => {
    const c = await w.categories.create(IDS.ownerA, {
      parent_id: null,
      translations: [
        { locale: 'sv', name: 'Stil' },
        { locale: 'en', name: 'Style' },
      ],
    });
    expect(released(w)).toEqual(
      expect.arrayContaining([
        '/blog/category/stil',
        '/en/blog/category/style',
        '/blog/category/style',
      ]),
    );
    w.redirects.releaseLivePaths.mockClear();
    await w.categories.update(IDS.ownerA, c.id, {
      parent_id: null,
      expected_updated_at: c.updated_at,
      translations: [{ locale: 'sv', name: 'Mode' }],
    });
    expect(released(w)).toEqual(['/blog/category/mode']);
  });

  it('tag create / update and on-the-fly tags release their paths', async () => {
    const t = await w.tags.create(IDS.ownerA, {
      translations: [{ locale: 'sv', name: 'Rea' }],
    });
    expect(released(w)).toEqual(['/blog/tag/rea']);
    w.redirects.releaseLivePaths.mockClear();
    await w.tags.update(IDS.ownerA, t.id, {
      expected_updated_at: t.updated_at,
      translations: [{ locale: 'sv', name: 'Kampanj' }],
    });
    expect(released(w)).toEqual(['/blog/tag/kampanj']);
    w.redirects.releaseLivePaths.mockClear();
    await w.posts.create(
      IDS.ownerA,
      postDto({ tags: [{ new_name: 'Nyhet', locale: 'sv' }] }),
    );
    expect(released(w)).toEqual(['/blog/tag/nyhet']);
    // An existing tag picked again is not re-released.
    w.redirects.releaseLivePaths.mockClear();
    await w.posts.create(
      IDS.ownerA,
      postDto({
        translations: [tr('sv', 'Andra')],
        tags: [{ new_name: 'Nyhet', locale: 'sv' }],
      }),
    );
    expect(released(w)).toEqual([]);
  });

  it('the schedule task releases the paths of posts that went live', async () => {
    const a = await w.posts.create(
      IDS.ownerA,
      postDto({ translations: [tr('sv', 'Snart'), tr('en', 'Soon')] }),
    );
    const b = await w.posts.create(
      IDS.ownerB,
      postDto({ translations: [tr('en', 'Later')] }),
    );
    const later = new Date(Date.now() + DAY).toISOString();
    await w.posts.publish(IDS.ownerA, a.id, later);
    await w.posts.publish(IDS.ownerB, b.id, later);
    w.redirects.releaseLivePaths.mockClear();
    await w.schedule.run(new Date(Date.now() + 2 * DAY), {});
    const calls = w.redirects.releaseLivePaths.mock.calls.map((c) => ({
      store: c[0] as string,
      paths: [...(c[1] as string[])].sort(),
    }));
    expect(calls).toEqual(
      expect.arrayContaining([
        {
          store: IDS.storeA,
          paths: ['/blog/snart', '/blog/soon', '/en/blog/soon'].sort(),
        },
        { store: IDS.storeB, paths: ['/blog/later'] },
      ]),
    );
    expect(calls).toHaveLength(2);
  });
});
