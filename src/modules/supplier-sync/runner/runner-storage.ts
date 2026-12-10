import type { FactoryProvider } from '@nestjs/common';
import { PublicStorage } from '../../storage/public-storage';
import { buildObjectStorages } from '../../storage/storage.module';
import { parseStorageConfig } from '../../storage/storage.config';
import { MEDIA_PUBLIC_STORAGE } from '../media/media-store';

/**
 * The media storage of the sync runner (PHASE5-DESIGN 19.1). The runner
 * module does not import StorageModule: that module also provides
 * StorageHealthService, whose start-up probes the buckets and can refuse to
 * start. This provider builds the object storages from the same environment
 * the API reads (parseStorageConfig) and wraps the media store in
 * PublicStorage. The runner process must therefore be started with the
 * API's storage environment (an owner's deploy step).
 *
 * Built when the runner module is created; nothing is probed or listed at
 * load (no network call: the S3 client connects on first use).
 */
export function buildRunnerPublicStorage(
  env: NodeJS.ProcessEnv = process.env,
): PublicStorage {
  const cfg = parseStorageConfig(env);
  const { media } = buildObjectStorages(cfg);
  return new PublicStorage(media, cfg);
}

/** The runner's storage environment could not be read: media runs fail. */
export class MediaStorageUnavailableError extends Error {
  constructor() {
    super('The media storage of the sync runner is not configured');
    this.name = 'MediaStorageUnavailableError';
  }
}

/** Keys the framework reads on a provider instance. */
const INSPECTED_KEYS = new Set([
  'then',
  'constructor',
  'onModuleInit',
  'onApplicationBootstrap',
  'onModuleDestroy',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
  'toJSON',
]);

/**
 * Nest builds every provider when the runner starts. A storage environment
 * that cannot be read must not stop the runner from executing the other run
 * kinds (imports, prices, stock): the storage is then a stand-in whose every
 * use throws MediaStorageUnavailableError, so only a media run fails (its
 * error names the class only, never the environment).
 */
export function buildRunnerPublicStorageOrStandIn(
  env: NodeJS.ProcessEnv = process.env,
): PublicStorage {
  try {
    return buildRunnerPublicStorage(env);
  } catch {
    return new Proxy({} as PublicStorage, {
      get(_target, key) {
        // Nest looks for a promise and for lifecycle hooks on every
        // provider it builds: those reads answer "none".
        if (typeof key === 'symbol' || INSPECTED_KEYS.has(key)) {
          return undefined;
        }
        throw new MediaStorageUnavailableError();
      },
    });
  }
}

export const RUNNER_MEDIA_STORAGE_PROVIDER: FactoryProvider<PublicStorage> = {
  provide: MEDIA_PUBLIC_STORAGE,
  useFactory: () => buildRunnerPublicStorageOrStandIn(),
};
