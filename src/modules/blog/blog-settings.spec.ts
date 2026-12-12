import { validateStoreAppSettings } from '../../common/store-apps/settings-validators';
import {
  isStoreAppKey,
  STORE_APPS,
} from '../../common/store-apps/store-apps.registry';
import { normalizeBlogSettings, validateBlogSettings } from './blog-settings';

describe('blog settings (M184 §4.1)', () => {
  it('the app is registered: any store type, no deps, private settings', () => {
    expect(isStoreAppKey('blog')).toBe(true);
    expect(STORE_APPS.blog).toEqual({
      key: 'blog',
      name_key: 'blog.name',
      description_key: 'blog.description',
      requires_independent: false,
      depends_on: [],
      expose_settings_to_storefront: false,
    });
  });

  it('defaults', () => {
    expect(normalizeBlogSettings(undefined)).toEqual({
      title: {},
      description: {},
      show_author: true,
      show_reading_time: true,
      show_share: true,
      posts_per_page: 12,
      sidebar_widgets: ['search', 'recent', 'categories', 'tags'],
      sidebar_recent_count: 5,
      sidebar_category_counts: true,
      sidebar_tag_limit: 45,
    });
  });

  it('lenient read keeps valid values and the widget order; [] = no sidebar', () => {
    const s = normalizeBlogSettings({
      title: { sv: ' Blogg ', xx: 'no', en: 5 },
      posts_per_page: 6,
      sidebar_widgets: ['tags', 'search'],
      show_share: false,
      sidebar_tag_limit: 99,
    });
    expect(s.title).toEqual({ sv: 'Blogg' });
    expect(s.posts_per_page).toBe(6);
    expect(s.sidebar_widgets).toEqual(['tags', 'search']);
    expect(s.show_share).toBe(false);
    expect(s.sidebar_tag_limit).toBe(45);
    expect(
      normalizeBlogSettings({ sidebar_widgets: [] }).sidebar_widgets,
    ).toEqual([]);
    expect(
      normalizeBlogSettings({ sidebar_widgets: ['tags', 'tags'] })
        .sidebar_widgets,
    ).toEqual(['search', 'recent', 'categories', 'tags']);
  });

  it('strict write: unknown keys, ranges, widget list, texts', () => {
    expect(validateBlogSettings({}).ok).toBe(true);
    expect(
      validateBlogSettings({
        title: { sv: 'Blogg' },
        description: { en: 'News' },
        show_author: false,
        posts_per_page: 48,
        sidebar_widgets: [],
        sidebar_recent_count: 10,
        sidebar_category_counts: false,
        sidebar_tag_limit: 5,
      }).ok,
    ).toBe(true);
    for (const bad of [
      { foo: 1 },
      { posts_per_page: 5 },
      { posts_per_page: 49 },
      { sidebar_recent_count: 0 },
      { sidebar_tag_limit: 4.5 },
      { show_share: 'yes' },
      { sidebar_widgets: ['search', 'search'] },
      { sidebar_widgets: ['calendar'] },
      { title: { sv: 'x'.repeat(81) } },
      { title: { xx: 'Blog' } },
      { description: 'text' },
    ]) {
      expect(validateBlogSettings(bad).ok).toBe(false);
    }
    expect(validateBlogSettings([]).ok).toBe(false);
  });

  it('is wired into the store-apps settings validators', () => {
    expect(validateStoreAppSettings('blog', { foo: 1 })).toHaveLength(1);
    expect(validateStoreAppSettings('blog', { posts_per_page: 12 })).toEqual(
      [],
    );
  });
});
