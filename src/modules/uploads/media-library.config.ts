/**
 * Media library settings (M179 phase A). The rollout switch is an API
 * setting, not a store app: both values are read from the environment at
 * call time, so a restart with a changed env takes effect without a deploy
 * or a dashboard rebuild, and tests can pass their own env.
 *
 *   MEDIA_LIBRARY_STORES     comma-separated store ids, or `*` for every
 *                            store. Empty or unset = off everywhere.
 *   MEDIA_LIBRARY_PROVIDERS  `1` enables the library for providers.
 */
import { UserRole } from '@prisma/client';
import { RTE_CONTENT_UPLOAD_FOLDER } from '@multi-stores/core/rich-content';

export interface MediaLibraryConfig {
  /** `'*'` = every store; otherwise the enabled store ids (may be empty). */
  stores: '*' | Set<string>;
  providers: boolean;
}

export function mediaLibraryConfig(
  env: NodeJS.ProcessEnv = process.env,
): MediaLibraryConfig {
  const parts = (env.MEDIA_LIBRARY_STORES ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const providers = ['1', 'true', 'on'].includes(
    (env.MEDIA_LIBRARY_PROVIDERS ?? '').trim().toLowerCase(),
  );
  return {
    stores: parts.includes('*') ? '*' : new Set(parts),
    providers,
  };
}

/** True when the library is switched on for `storeId`. */
export function mediaLibraryStoreEnabled(
  cfg: MediaLibraryConfig,
  storeId: string | null | undefined,
): boolean {
  if (!storeId) return false;
  return cfg.stores === '*' || cfg.stores.has(storeId);
}

/** Folder of imported media (`storeBuffer(..., 'imports')` in the importer). */
export const MEDIA_IMPORTS_FOLDER = 'imports';

/**
 * Folders the library may LIST, per role. A folder that is not here is never
 * returned to anyone: video posters (orphan-sweep candidates), avatars,
 * logos, favicons, page SEO images, `general` (legal logos), kit assets
 * (`template-imports/...`) and the customer upload / preview folders.
 * ADMIN and CUSTOMER have no library.
 */
export const MEDIA_LIBRARY_FOLDERS: Readonly<
  Record<UserRole, readonly string[]>
> = {
  [UserRole.ADMIN]: [],
  [UserRole.CREATOR]: [
    'products',
    'custom-products',
    'custom-fields',
    RTE_CONTENT_UPLOAD_FOLDER,
    MEDIA_IMPORTS_FOLDER,
    'page-blocks',
    'store-hero',
    'creator-categories',
  ],
  [UserRole.PROVIDER]: ['products', RTE_CONTENT_UPLOAD_FOLDER],
  [UserRole.CUSTOMER]: [],
};

/** Source filter of the list (`source=` query value → folders). */
export const MEDIA_LIBRARY_SOURCES = {
  products: ['products', 'custom-products', 'custom-fields'],
  content: [RTE_CONTENT_UPLOAD_FOLDER],
  imports: [MEDIA_IMPORTS_FOLDER],
  store: ['page-blocks', 'store-hero', 'creator-categories'],
} as const satisfies Record<string, readonly string[]>;

export type MediaLibrarySource = keyof typeof MEDIA_LIBRARY_SOURCES;

export const MEDIA_LIBRARY_SOURCE_VALUES = [
  'all',
  ...(Object.keys(MEDIA_LIBRARY_SOURCES) as MediaLibrarySource[]),
] as const;

/** The source group of a folder, or null when the folder is in no group. */
export function mediaSourceOfFolder(folder: string): MediaLibrarySource | null {
  for (const [source, folders] of Object.entries(MEDIA_LIBRARY_SOURCES)) {
    if ((folders as readonly string[]).includes(folder))
      return source as MediaLibrarySource;
  }
  return null;
}

/**
 * Content types the library returns in phase A: stored raster images only
 * (the values `CONTENT_TYPES` of the uploads service records for `.webp`,
 * `.png`, `.jpg` / `.jpeg`). SVG, PDF, AI and MP4 rows are never listed.
 */
export const MEDIA_LIBRARY_CONTENT_TYPES: readonly string[] = [
  'image/webp',
  'image/png',
  'image/jpeg',
];

/** File extensions of the same raster types (backfill key rule). */
export const MEDIA_LIBRARY_RASTER_EXTS: readonly string[] = [
  '.webp',
  '.png',
  '.jpg',
  '.jpeg',
];

/**
 * Folders of the role narrowed by a `source` filter. `all` (or no filter)
 * = every folder of the role; a group the role has no folder of = `[]`.
 */
export function mediaFoldersFor(
  role: UserRole,
  source: MediaLibrarySource | 'all' | undefined,
): string[] {
  const allowed = MEDIA_LIBRARY_FOLDERS[role] ?? [];
  if (!source || source === 'all') return [...allowed];
  const group: readonly string[] = MEDIA_LIBRARY_SOURCES[source] ?? [];
  return allowed.filter((f) => group.includes(f));
}
