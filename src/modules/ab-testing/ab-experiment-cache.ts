import { Injectable } from '@nestjs/common';
import { AB_EXPERIMENT_CACHE_TTL_MS } from './ab-testing.constants';

/** What the beacon needs to know about one experiment. */
export interface CachedExperiment {
  id: string;
  store_id: string;
  store_slug: string;
  store_active: boolean;
  status: string;
  split_b: number;
  visitor_salt: string;
  /** Ids of its products and custom products (the ids cart lines use). */
  product_ids: ReadonlySet<string>;
}

interface Entry {
  value: CachedExperiment | null;
  expiresAt: number;
}

/** Bound on cached ids so a scan over random ids cannot grow memory. */
const MAX_ENTRIES = 2000;

/**
 * Per-process lookup cache of the public beacon (id -> experiment or "none").
 * Dropped by every transition / save of that experiment on this instance; on
 * another instance a stale answer lives at most AB_EXPERIMENT_CACHE_TTL_MS
 * (a beacon counted up to 30 s after a stop is accepted).
 */
@Injectable()
export class AbExperimentCache {
  private readonly entries = new Map<string, Entry>();

  get(id: string, now: number): CachedExperiment | null | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(id);
      return undefined;
    }
    return entry.value;
  }

  set(id: string, value: CachedExperiment | null, now: number): void {
    if (this.entries.size >= MAX_ENTRIES) {
      for (const [key, entry] of this.entries) {
        if (entry.expiresAt <= now) this.entries.delete(key);
      }
      if (this.entries.size >= MAX_ENTRIES) {
        for (const key of this.entries.keys()) {
          this.entries.delete(key);
          break;
        }
      }
    }
    this.entries.set(id, {
      value,
      expiresAt: now + AB_EXPERIMENT_CACHE_TTL_MS,
    });
  }

  drop(id: string): void {
    this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
  }
}
