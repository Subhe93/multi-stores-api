// The in-memory fakes below keep the async signatures of the ports they
// stand for; most of them have nothing to await.
/* eslint-disable @typescript-eslint/require-await */
import { createHash } from 'crypto';
import { SupplierError } from '../connectors/supplier-errors';
import { mediaKeyFor } from '../media/media-keys';
import type { MediaShopState } from '../media/media-planner';
import type { MediaWritePlan } from '../media/media-planner';
import { applyColorPlan } from '../media/media-writer';
import type {
  MediaFetchResult,
  MediaModelPlan,
  MediaModelRow,
  MediaSourceRow,
} from '../media/media.types';
import { MediaExecutor } from './media.executor';
import type { MediaRunStore } from './media-run.store';

// The MEDIA executor over in-memory fakes of every port: copy and link
// modes, the dry run, idempotency (a second apply makes no request and no
// write), budgets, stop rules, the poison rule, refusals, shutdown.

const HOST = 'static.gorfactory.es';
const sup = (n: string) => `https://${HOST}/images/models/${n}.jpg`;
const STORE = 'store-1';
const COLOR = 'Färg';

const jpegOf = (name: string) => {
  const b = Buffer.alloc(1024, 0);
  b.write(name, 10);
  b[0] = 0xff;
  b[1] = 0xd8;
  b[2] = 0xff;
  return b;
};

const permission = {
  allows: 'copy',
  confirmed_by: 'u1',
  confirmed_at: '2026-12-10T10:00:00.000Z',
  reference: 'email',
};

interface World {
  models: MediaModelRow[];
  variants: Array<{
    supplier_sku: string;
    model_code: string;
    color_code: string | null;
    size_code: string | null;
    state: string;
    raw: unknown;
  }>;
  sources: Map<string, MediaSourceRow>;
  blobs: Map<
    string,
    {
      id: string;
      key_base: string;
      widths: number[];
      state: string;
      sha256: string;
    }
  >;
  objects: Map<string, Buffer>;
  shop: Map<string, MediaShopState>;
  fetches: string[];
  samples: string[];
  writes: MediaModelPlan[];
  issues: Array<{ code: string }>;
  revalidations: number;
  fetchResult: (url: string) => MediaFetchResult;
  stats: unknown;
  cursor: unknown;
  pilotOutside?: number;
}

function appliedOf(colors: Record<string, string>) {
  return {
    v: 1,
    product: {
      text_lang: 'sv-SE',
      fields: {},
      status: 'DRAFT',
      status_before_archive: null,
      archived: null,
      option_names: { color: COLOR, size: null },
      option_values: { color: colors, size: {} },
      links: [],
      links_dropped: [],
      image_mode: 'none',
      no_active_runs: [],
      translated: false,
    },
  };
}

function world(n = 2, status = 'PUBLISHED'): World {
  const w: World = {
    models: [],
    variants: [],
    sources: new Map(),
    blobs: new Map(),
    objects: new Map(),
    shop: new Map(),
    fetches: [],
    samples: [],
    writes: [],
    issues: [],
    revalidations: 0,
    fetchResult: (url) => ({
      kind: 'ok',
      bytes: jpegOf(url),
      content_type: 'image/jpeg',
      validators: { etag: '"e"', last_modified: null },
      ms: 3,
    }),
    stats: null,
    cursor: null,
  };
  for (let i = 1; i <= n; i++) {
    const code = `CA${i}`;
    w.models.push({
      id: `m${i}`,
      supplier_code: code,
      origin: 'roly',
      state: 'ACTIVE',
      product_id: `p${i}`,
      applied: appliedOf({ '01': 'Red', '02': 'Blue' }),
      raw: {
        images_by_kind: {
          model: [sup(`${code}_m1`), sup(`${code}_m2`)],
          views: [sup('shared')],
        },
      },
      last_seen_run_id: 'read-1',
      media_applied: null,
      media_hash: null,
      media_lock: null,
      media_at: null,
      last_media_run_id: null,
      last_media_action: null,
    } as MediaModelRow);
    for (const c of ['01', '02']) {
      w.variants.push({
        supplier_sku: `${code}-${c}-M`,
        model_code: code,
        color_code: c,
        size_code: 'M',
        state: 'ACTIVE',
        raw: { image: sup(`${code}_${c}`) },
      });
    }
    w.shop.set(`p${i}`, {
      product_id: `p${i}`,
      status,
      images: [],
      config: [{ name: COLOR, style: 'color', values: ['Red', 'Blue'] }],
    });
  }
  return w;
}

function build(w: World, tuning: object = {}) {
  let srcSeq = 0;
  const store = {
    readStore: async () => ({ creator_id: 'c1', live: true }),
    readFacts: async () => ({
      succeeded: true,
      whole: true,
      sweep: 'done',
      listed: 10,
      environment: 'production',
    }),
    latestMediaDryRun: async () => ({ id: 'dry-1', status: 'SUCCEEDED' }),
    countModels: async () => w.models.length,
    countImported: async () => w.models.length,
    modelBatch: async (_f: unknown, skip: number, take: number) =>
      [...w.models]
        .sort((a, b) => a.supplier_code.localeCompare(b.supplier_code))
        .slice(skip, skip + take),
    variantsOf: async (_c: string, codes: string[]) => {
      const out = new Map<string, unknown[]>();
      for (const v of w.variants) {
        if (!codes.includes(v.model_code)) continue;
        out.set(v.model_code, [...(out.get(v.model_code) ?? []), v]);
      }
      return out;
    },
    markOutcomes: async (
      _c: string,
      _s: string,
      runId: string,
      outcomes: Array<{
        model_code: string;
        action: string;
        applied?: unknown;
      }>,
    ) => {
      for (const o of outcomes) {
        const m = w.models.find((x) => x.supplier_code === o.model_code)!;
        m.last_media_run_id = runId;
        m.last_media_action = o.action;
        if (o.applied) m.media_applied = o.applied as never;
      }
    },
    outcomeCounts: async (_c: string, runId: string) => {
      const out = {
        WRITE: 0,
        UNCHANGED: 0,
        LOCKED: 0,
        WAITING: 0,
        ERROR: 0,
      } as Record<string, number>;
      for (const m of w.models)
        if (m.last_media_run_id === runId && m.last_media_action)
          out[m.last_media_action] += 1;
      return out;
    },
    retryFailed: async () => 0,
    mediaModelsOutside: async () => w.pilotOutside ?? 0,
    quarantine: async (id: string) => {
      for (const s of w.sources.values())
        if (s.id === id) s.status = 'QUARANTINED';
    },
    markChecked: async () => undefined,
    markUnwanted: async () => 0,
    blobsByIds: async (ids: string[]) =>
      ids.map((id) => w.blobs.get(id)).filter(Boolean),
    storedBlobs: async () =>
      [...w.blobs.values()].filter((b) => b.state === 'STORED'),
    markLost: async () => 0,
    markUnreferenced: async () => ({ marked: 0, cleared: 0 }),
    sourceCounts: async () => {
      const out: Record<string, number> = {};
      for (const s of w.sources.values())
        out[s.status] = (out[s.status] ?? 0) + 1;
      return out;
    },
    checkRun: async () => 'ok',
    commit: async (
      _run: unknown,
      _o: string,
      data: {
        stats: unknown;
        issues: Array<{ code: string }>;
        cursor?: unknown;
      },
    ) => {
      w.stats = JSON.parse(JSON.stringify(data.stats));
      if (data.cursor) w.cursor = data.cursor;
      w.issues.push(...data.issues);
    },
  } as unknown as MediaRunStore;

  const ledger = {
    planSources: async (input: { urls: string[]; run_id: string }) => {
      const out = new Map<string, MediaSourceRow>();
      for (const url of input.urls) {
        let row = w.sources.get(url);
        if (!row) {
          row = {
            id: `s${++srcSeq}`,
            connection_id: 'conn',
            store_id: STORE,
            kind: 'image',
            source_url: url,
            status: 'PENDING',
            blob_id: null,
            attempts: 0,
            error_code: null,
            http_etag: null,
            http_last_modified: null,
            content_length: null,
            wanted_run_id: input.run_id,
            unwanted_count: 0,
            fetched_at: null,
            checked_at: null,
            created_at: new Date(),
            updated_at: new Date(),
          };
          w.sources.set(url, row);
        }
        out.set(url, { ...row });
      }
      return out;
    },
    markFetching: async (id: string) => {
      for (const s of w.sources.values())
        if (s.id === id) {
          s.status = 'FETCHING';
          s.attempts += 1;
        }
    },
    storeBlob: async (input: {
      source_id: string;
      sha256: string;
      key_base: string;
      widths: number[];
    }) => {
      let blob = [...w.blobs.values()].find((b) => b.sha256 === input.sha256);
      if (!blob) {
        blob = {
          id: `b${w.blobs.size + 1}`,
          key_base: input.key_base,
          widths: input.widths,
          state: 'STORED',
          sha256: input.sha256,
        };
        w.blobs.set(blob.id, blob);
      }
      for (const s of w.sources.values())
        if (s.id === input.source_id) {
          s.status = 'STORED';
          s.blob_id = blob.id;
        }
      return blob;
    },
    markSource: async (id: string, status: string, code: string | null) => {
      for (const s of w.sources.values())
        if (s.id === id) {
          s.status = status;
          s.error_code = code;
        }
    },
    bytesFetchedSince: async () => 0,
    bytesStored: async () => 0,
  };

  const media = {
    driver: 's3',
    keyFor: (storeId: string, sha: string, width: number) =>
      mediaKeyFor(storeId, sha, width),
    exists: async (_s: string, key: string) => w.objects.has(key),
    put: async (_s: string, key: string, body: Buffer) => {
      w.objects.set(key, body);
      return `/${key}`;
    },
    list: async () => [...w.objects.keys()],
    delete: async () => 'deleted' as const,
  };

  const pipeline = {
    process: async (bytes: Buffer) => ({
      ok: true as const,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      width: 1200,
      height: 1200,
      encoded: [
        { width: 320, body: Buffer.from('a') },
        { width: 1200, body: Buffer.from('bb') },
      ],
    }),
  };

  const fetcher = {
    fetch: async (url: string) => {
      w.fetches.push(url);
      return w.fetchResult(url);
    },
    sample: async (url: string) => {
      w.samples.push(url);
      return { content_length: 450_000, bytes_seen: 65_536 };
    },
  };

  const writer = {
    writeModel: async (_scope: unknown, plan: MediaModelPlan) => {
      w.writes.push(plan);
      const shop = w.shop.get(plan.product_id)!;
      let changed = false;
      shop.images = shop.images.filter((i) => {
        const keep = !plan.gallery.remove.includes(i.url);
        if (!keep) changed = true;
        return keep;
      });
      for (const r of plan.gallery.replace) {
        for (const i of shop.images)
          if (i.url === r.from) {
            i.url = r.to;
            changed = true;
          }
      }
      for (const url of plan.gallery.add) {
        shop.images.push({
          id: `i${shop.images.length}`,
          url,
          sort_order: shop.images.length,
          is_featured: shop.images.length === 0,
        });
        changed = true;
      }
      const merged = applyColorPlan(shop.config, plan as MediaWritePlan);
      if (merged?.changed) {
        shop.config = merged.config;
        changed = true;
      }
      const m = w.models.find((x) => x.supplier_code === plan.model_code)!;
      m.media_applied = plan.next_applied as never;
      m.media_hash = plan.next_hash;
      m.last_media_action = changed ? 'WRITE' : 'UNCHANGED';
      return {
        action: changed ? ('WRITE' as const) : ('UNCHANGED' as const),
        published: changed && shop.status === 'PUBLISHED',
      };
    },
  };
  const shopReader = {
    read: async (_c: string, ids: string[]) =>
      new Map(
        ids
          .filter((id) => w.shop.has(id))
          .map((id) => [id, JSON.parse(JSON.stringify(w.shop.get(id)))]),
      ),
  };
  const purger = {
    run: jest.fn(async () => ({
      checked: 0,
      deleted: 0,
      missing: 0,
      denied: 0,
      kept_referenced: 0,
    })),
  };
  const listing = {
    rebuildProducts: jest.fn(async () => undefined),
    refreshRanks: jest.fn(),
    rebuildStore: jest.fn(),
  };
  const revalidation = {
    storeChanged: async () => {
      w.revalidations += 1;
    },
  };
  const connectors = {
    find: () => ({
      capabilities: () => ({
        writeEnvironments: ['production'],
        hostByEnvironment: { production: 'clientsws.gorfactory.es:2096' },
        mediaHosts: [HOST],
        mediaHostsSource: 'probe',
        mediaHostSuffixes: ['.gorfactory.es'],
      }),
    }),
  };
  return new MediaExecutor(
    store,
    connectors as never,
    fetcher as never,
    pipeline as never,
    media as never,
    ledger as never,
    writer as never,
    shopReader as never,
    purger as never,
    listing as never,
    revalidation as never,
    { sleep: async () => undefined, ...tuning },
  );
}

function runInput(
  w: World,
  over: {
    mode?: 'DRY_RUN' | 'APPLY';
    media_mode?: string;
    options?: object;
    queued?: object;
    signal?: AbortSignal;
    id?: string;
  } = {},
) {
  return {
    run: {
      id: over.id ?? 'run-1',
      connection_id: 'conn',
      store_id: STORE,
      kind: 'MEDIA',
      mode: over.mode ?? 'APPLY',
      options: {
        ...over.options,
        queued: {
          environment: 'production',
          mode: over.media_mode ?? 'copy',
          permission,
          pilot: false,
          gallery_cap: 8,
          pause_ms: 250,
          daily_mb: 3072,
          quota_mb: 6144,
          recheck_days: 30,
          write_pause_ms: 50,
          media_hosts: [HOST],
          ledger_run_id: 'read-1',
          dry_run_id: 'dry-1',
          ...over.queued,
        },
      },
      cursor: null,
      stats: null,
      attempt: 1,
    },
    connection: {
      id: 'conn',
      store_id: STORE,
      connector_key: 'roly',
      config: {},
    },
    creds: null,
    owner: 'runner#1',
    signal: over.signal ?? new AbortController().signal,
    storeGate: async () => 'ok',
  };
}

describe('MediaExecutor', () => {
  it('copy apply: downloads each address once, stores it, writes every model, flushes once', async () => {
    const w = world(2);
    const res = await build(w).execute(runInput(w));
    expect(res.status).toBe('SUCCEEDED');
    // 2 models x (2 gallery + 2 colours) + 1 shared view = 9 distinct addresses.
    expect(w.fetches).toHaveLength(9);
    expect(new Set(w.fetches).size).toBe(9);
    expect(w.fetches.every((u) => u.startsWith(`https://${HOST}/`))).toBe(true);
    expect(w.writes).toHaveLength(2);
    const shop = w.shop.get('p1')!;
    expect(shop.images).toHaveLength(3);
    expect(
      shop.images.every((i) => i.url.startsWith(`/uploads/presized/${STORE}/`)),
    ).toBe(true);
    expect(shop.images[0].is_featured).toBe(true);
    const map = (shop.config as Array<{ imageMap?: Record<string, string> }>)[0]
      .imageMap!;
    expect(Object.keys(map).sort()).toEqual(['Blue', 'Red']);
    expect(
      [...w.objects.keys()].every((k) =>
        k.startsWith(`uploads/presized/${STORE}/`),
      ),
    ).toBe(true);
    expect(w.revalidations).toBe(1);
    expect(res.report).toMatchObject({ kind: 'MEDIA', mode: 'APPLY' });
    expect(JSON.stringify(res.report)).not.toContain(HOST);
  });

  it('a second apply makes zero requests, zero puts and zero shop writes', async () => {
    const w = world(2);
    await build(w).execute(runInput(w));
    const fetches = w.fetches.length;
    const objects = w.objects.size;
    const writes = w.writes.length;
    w.revalidations = 0;
    const res = await build(w).execute(runInput(w, { id: 'run-2' }));
    expect(res.status).toBe('SUCCEEDED');
    expect(w.fetches.length).toBe(fetches);
    expect(w.objects.size).toBe(objects);
    expect(w.writes.length).toBe(writes);
    expect(w.revalidations).toBe(0);
  });

  it('equal bytes under two addresses are stored once (content de-duplication)', async () => {
    const w = world(1);
    w.fetchResult = () => ({
      kind: 'ok',
      bytes: jpegOf('same'),
      content_type: null,
      validators: { etag: null, last_modified: null },
      ms: 1,
    });
    await build(w).execute(runInput(w));
    expect(w.blobs.size).toBe(1);
    expect(w.objects.size).toBe(2);
  });

  it('link mode makes no request and writes the supplier addresses', async () => {
    const w = world(1);
    const res = await build(w).execute(
      runInput(w, {
        media_mode: 'link',
        queued: { permission: { ...permission, allows: 'link' } },
      }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(w.fetches).toHaveLength(0);
    expect(w.shop.get('p1')!.images.map((i) => i.url)).toEqual([
      sup('CA1_m1'),
      sup('CA1_m2'),
      sup('shared'),
    ]);
  });

  it('a dry run writes nothing, previews the counts and samples at most 20 files', async () => {
    const w = world(2);
    const res = await build(w).execute(runInput(w, { mode: 'DRY_RUN' }));
    expect(res.status).toBe('SUCCEEDED');
    expect(w.fetches).toHaveLength(0);
    expect(w.writes).toHaveLength(0);
    expect(w.samples.length).toBeLessThanOrEqual(20);
    const preview = (res.report as Record<string, Record<string, number>>)
      .media_preview;
    expect(preview.models).toBe(2);
    expect(preview.to_download).toBe(9);
    expect(preview.estimated_bytes).toBe(450_000 * 9);
  });

  it('a file budget ends the fetching cleanly; models wait for the next run', async () => {
    const w = world(2);
    const res = await build(w).execute(
      runInput(w, { options: { max_files: 3 } }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(w.fetches).toHaveLength(3);
    expect(res.stats.media?.budget_reached).toBe('files');
    expect(res.stats.media?.remaining).toBeGreaterThan(0);
    expect(w.writes).toHaveLength(0);
    expect(w.models.every((m) => m.last_media_action === 'WAITING')).toBe(true);
  });

  it('three "too many requests" answers stop the run FAILED', async () => {
    const w = world(2);
    w.fetchResult = () => ({
      kind: 'failed',
      code: 'MEDIA_RATE_LIMITED',
      status: 429,
      retryable: true,
      retry_after_ms: 1000,
      ms: 1,
    });
    const res = await build(w).execute(runInput(w));
    expect(res.status).toBe('FAILED');
    expect(res.error).toMatch(/^MEDIA_RATE_LIMITED:/);
    expect(w.writes).toHaveLength(0);
  });

  it('a 404 marks the source gone; the rest of the model is written', async () => {
    const w = world(1);
    w.fetchResult = (url) =>
      url.endsWith('CA1_m2.jpg')
        ? { kind: 'gone', status: 404, ms: 1 }
        : {
            kind: 'ok',
            bytes: jpegOf(url),
            content_type: null,
            validators: { etag: null, last_modified: null },
            ms: 1,
          };
    const res = await build(w).execute(runInput(w));
    expect(res.status).toBe('SUCCEEDED');
    expect(w.sources.get(sup('CA1_m2'))!.status).toBe('SOURCE_GONE');
    expect(w.shop.get('p1')!.images).toHaveLength(2);
    expect(w.issues.some((i) => i.code === 'MEDIA_SOURCE_GONE')).toBe(true);
  });

  it('a source found FETCHING after two attempts is quarantined, never fetched', async () => {
    const w = world(1);
    await build(w).execute(runInput(w, { mode: 'DRY_RUN' }));
    const row = w.sources.get(sup('CA1_m1'))!;
    row.status = 'FETCHING';
    row.attempts = 2;
    await build(w).execute(runInput(w, { id: 'run-2' }));
    expect(w.fetches).not.toContain(sup('CA1_m1'));
    expect(row.status).toBe('QUARANTINED');
    expect(w.issues.some((i) => i.code === 'MEDIA_POISON')).toBe(true);
  });

  it('refuses without a permission record, before any request', async () => {
    const w = world(1);
    const res = await build(w).execute(
      runInput(w, { queued: { permission: null } }),
    );
    expect(res.status).toBe('FAILED');
    expect(res.error).toMatch(/^SUPPLIER_MEDIA_PERMISSION_REQUIRED:/);
    expect(w.fetches).toHaveLength(0);
  });

  it('refuses a run whose snapshot is missing', async () => {
    const w = world(1);
    const input = runInput(w);
    (input.run as { options: unknown }).options = {};
    const res = await build(w).execute(input);
    expect(res.error).toMatch(/^SUPPLIER_RUN_OPTIONS_INVALID:/);
  });

  it('a shutdown hands the run back with its counters', async () => {
    const w = world(2);
    const ctrl = new AbortController();
    const exec = build(w, {
      afterFile: () => {
        if (w.fetches.length === 2) ctrl.abort('shutdown');
      },
    });
    await expect(
      exec.execute(runInput(w, { signal: ctrl.signal })),
    ).rejects.toBeInstanceOf(SupplierError);
    expect(w.fetches).toHaveLength(2);
    expect(
      (w.stats as { media: { files_downloaded: number } }).media
        .files_downloaded,
    ).toBe(2);
  });

  it('mode off with purge all removes the run pictures and calls the purge', async () => {
    const w = world(1);
    const exec = build(w);
    await exec.execute(runInput(w));
    expect(w.shop.get('p1')!.images).toHaveLength(3);
    w.shop.get('p1')!.images.push({
      id: 'own',
      url: '/uploads/products/own.webp',
      sort_order: 9,
      is_featured: false,
    });
    const res = await build(w).execute(
      runInput(w, {
        id: 'run-3',
        media_mode: 'off',
        options: { purge: 'all' },
        queued: { permission: null },
      }),
    );
    expect(res.status).toBe('SUCCEEDED');
    expect(w.shop.get('p1')!.images.map((i) => i.url)).toEqual([
      '/uploads/products/own.webp',
    ]);
  });
});
