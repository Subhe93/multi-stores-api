import { UserRole } from '@prisma/client';
import {
  MEDIA_LIBRARY_CONTENT_TYPES,
  MEDIA_LIBRARY_FOLDERS,
  MEDIA_LIBRARY_SOURCES,
  mediaFoldersFor,
  mediaLibraryConfig,
  mediaLibraryStoreEnabled,
  mediaSourceOfFolder,
} from './media-library.config';
import { UPLOAD_FOLDERS_BY_ROLE } from './uploads.service';

// M179 phase A: rollout switch parsing and the folder allowlist.

describe('mediaLibraryConfig', () => {
  it('is off everywhere when nothing is set', () => {
    const cfg = mediaLibraryConfig({});
    expect(cfg.stores).toEqual(new Set());
    expect(cfg.providers).toBe(false);
    expect(mediaLibraryStoreEnabled(cfg, 'store-1')).toBe(false);
  });

  it('parses a comma-separated store list, trimmed, without empty entries', () => {
    const cfg = mediaLibraryConfig({
      MEDIA_LIBRARY_STORES: ' store-1 , ,store-2,',
    });
    expect(cfg.stores).toEqual(new Set(['store-1', 'store-2']));
    expect(mediaLibraryStoreEnabled(cfg, 'store-1')).toBe(true);
    expect(mediaLibraryStoreEnabled(cfg, 'store-3')).toBe(false);
  });

  it('`*` enables every store but never a missing store id', () => {
    const cfg = mediaLibraryConfig({ MEDIA_LIBRARY_STORES: '*' });
    expect(cfg.stores).toBe('*');
    expect(mediaLibraryStoreEnabled(cfg, 'any')).toBe(true);
    expect(mediaLibraryStoreEnabled(cfg, null)).toBe(false);
    expect(mediaLibraryStoreEnabled(cfg, undefined)).toBe(false);
    expect(mediaLibraryStoreEnabled(cfg, '')).toBe(false);
  });

  it('enables providers only with an explicit on value', () => {
    expect(mediaLibraryConfig({ MEDIA_LIBRARY_PROVIDERS: '1' }).providers).toBe(
      true,
    );
    for (const v of ['', '0', 'off', 'no', undefined]) {
      expect(mediaLibraryConfig({ MEDIA_LIBRARY_PROVIDERS: v }).providers).toBe(
        false,
      );
    }
  });
});

describe('media library folder allowlist', () => {
  const NEVER = [
    'video-posters',
    'avatars',
    'logos',
    'favicons',
    'page-seo',
    'general',
    'template-imports',
    'customer-uploads',
    'customer-previews',
  ];

  it('never lists a private, sweep-candidate or customer folder for anyone', () => {
    for (const role of Object.values(UserRole)) {
      for (const folder of MEDIA_LIBRARY_FOLDERS[role]) {
        expect(NEVER).not.toContain(folder);
        expect(folder.startsWith('customer')).toBe(false);
        expect(folder.startsWith('template-imports')).toBe(false);
        expect(folder).not.toBe('*');
      }
    }
  });

  it('gives a creator the eight catalogue and store folders', () => {
    expect([...MEDIA_LIBRARY_FOLDERS[UserRole.CREATOR]].sort()).toEqual(
      [
        'content',
        'creator-categories',
        'custom-fields',
        'custom-products',
        'imports',
        'page-blocks',
        'products',
        'store-hero',
      ].sort(),
    );
  });

  it('gives a provider products and content only', () => {
    expect(MEDIA_LIBRARY_FOLDERS[UserRole.PROVIDER]).toEqual([
      'products',
      'content',
    ]);
  });

  it('gives admins and customers nothing', () => {
    expect(MEDIA_LIBRARY_FOLDERS[UserRole.ADMIN]).toEqual([]);
    expect(MEDIA_LIBRARY_FOLDERS[UserRole.CUSTOMER]).toEqual([]);
  });

  it('lists only folders the role can also upload to (imports aside)', () => {
    for (const role of [UserRole.CREATOR, UserRole.PROVIDER]) {
      for (const folder of MEDIA_LIBRARY_FOLDERS[role]) {
        if (folder === 'imports') continue;
        expect(UPLOAD_FOLDERS_BY_ROLE[role]).toContain(folder);
      }
    }
  });

  it('puts every creator folder in exactly one source group', () => {
    const grouped: string[] = Object.values(MEDIA_LIBRARY_SOURCES).flat();
    expect([...grouped].sort()).toEqual(
      [...MEDIA_LIBRARY_FOLDERS[UserRole.CREATOR]].sort(),
    );
    expect(new Set(grouped).size).toBe(grouped.length);
    expect(mediaSourceOfFolder('custom-fields')).toBe('products');
    expect(mediaSourceOfFolder('imports')).toBe('imports');
    expect(mediaSourceOfFolder('store-hero')).toBe('store');
    expect(mediaSourceOfFolder('video-posters')).toBeNull();
  });

  it('narrows the folders by source and by role', () => {
    expect(mediaFoldersFor(UserRole.CREATOR, 'store')).toEqual([
      'page-blocks',
      'store-hero',
      'creator-categories',
    ]);
    expect(mediaFoldersFor(UserRole.CREATOR, 'all')).toEqual([
      ...MEDIA_LIBRARY_FOLDERS[UserRole.CREATOR],
    ]);
    expect(mediaFoldersFor(UserRole.CREATOR, undefined)).toHaveLength(8);
    expect(mediaFoldersFor(UserRole.PROVIDER, 'products')).toEqual([
      'products',
    ]);
    expect(mediaFoldersFor(UserRole.PROVIDER, 'imports')).toEqual([]);
    expect(mediaFoldersFor(UserRole.PROVIDER, 'store')).toEqual([]);
    expect(mediaFoldersFor(UserRole.ADMIN, 'all')).toEqual([]);
  });

  it('returns raster content types only', () => {
    expect(MEDIA_LIBRARY_CONTENT_TYPES).toEqual([
      'image/webp',
      'image/png',
      'image/jpeg',
    ]);
  });
});
