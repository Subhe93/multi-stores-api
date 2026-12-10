import { Inject, Injectable } from '@nestjs/common';
import { PublicStorage } from '../../storage/public-storage';
import {
  assertStoreKey,
  mediaFolder,
  mediaKeyFor,
  mediaStorePrefix,
  mediaUrlOfKey,
} from './media-keys';
import { MediaStore } from './media.types';

/**
 * Token of the runner's PublicStorage (runner/runner-storage.ts). A symbol,
 * not the PublicStorage class: the runner module does not import
 * StorageModule (its health service probes the buckets at start-up).
 */
export const MEDIA_PUBLIC_STORAGE = Symbol('MEDIA_PUBLIC_STORAGE');

/** Keys listed per call of ObjectStorage.list. */
const LIST_PAGE = 1000;
/** Safety cap of one listing: far above the design's 50,000 objects. */
const LIST_MAX_PAGES = 500;

/*
 * Storage of the media run (PHASE5-DESIGN 6.2, 14): writes, lists and
 * deletes ONLY under `uploads/presized/<the run's store id>/`. Every key is
 * asserted against that prefix before it is used (test T-I1). The writer is
 * PublicStorage.put (one-year immutable cache header), not the uploads
 * service: no UploadedFile row is written (6.3).
 */
@Injectable()
export class PublicMediaStore extends MediaStore {
  constructor(
    @Inject(MEDIA_PUBLIC_STORAGE) private readonly storage: PublicStorage,
  ) {
    super();
  }

  /** `local` or `s3`: a full copy is refused on local disk (SUPPLIER_MEDIA_STORAGE_LOCAL). */
  get driver(): 'local' | 's3' {
    return this.storage.driver;
  }

  keyFor(storeId: string, sha256: string, width: number): string {
    const key = mediaKeyFor(storeId, sha256, width);
    assertStoreKey(storeId, key);
    return key;
  }

  async exists(storeId: string, key: string): Promise<boolean> {
    assertStoreKey(storeId, key);
    return this.storage.exists(mediaUrlOfKey(key));
  }

  async put(storeId: string, key: string, body: Buffer): Promise<string> {
    assertStoreKey(storeId, key);
    const prefix = mediaStorePrefix(storeId);
    const file = key.slice(prefix.length);
    const out = await this.storage.put(mediaFolder(storeId), file, body, {
      contentType: 'image/webp',
    });
    // PublicStorage builds the key itself: it must be the one asserted.
    if (out.key !== key) {
      throw new Error('The storage wrote another key than the one asserted');
    }
    return out.url;
  }

  async list(storeId: string, signal: AbortSignal): Promise<string[]> {
    const prefix = mediaStorePrefix(storeId);
    const out: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < LIST_MAX_PAGES; page++) {
      if (signal.aborted) break;
      const res = await this.storage.store.list(prefix, {
        maxKeys: LIST_PAGE,
        continuationToken: token,
      });
      for (const o of res.objects) {
        if (o.key.startsWith(prefix)) out.push(o.key);
      }
      token = res.nextContinuationToken;
      if (!token) break;
    }
    return out;
  }

  async delete(
    storeId: string,
    key: string,
  ): Promise<'deleted' | 'missing' | 'denied'> {
    assertStoreKey(storeId, key);
    try {
      const res = await this.storage.delete(mediaUrlOfKey(key));
      if (res.deleted) return 'deleted';
      return res.reason === 'missing' ? 'missing' : 'denied';
    } catch {
      // A refused delete never throws for the caller (14).
      return 'denied';
    }
  }
}
