import { wantedMedia } from './media-wanted';
import {
  planModelMedia,
  type MediaPlanInput,
  type MediaShopState,
  type PlannerSource,
} from './media-planner';
import type { MediaMode } from './media.constants';
import type { MediaApplied } from './media.types';

// T-U5: the rows of PHASE5-DESIGN sections 12 and 13.

const H = 'https://static.gorfactory.es/images/models';
const sup = (n: string) => `${H}/${n}.jpg`;
const ours = (n: string) => `/uploads/presized/store-1/${n}-p1_w1600.webp`;
const COLOR = 'Färg';

function sources(
  names: string[],
  status: PlannerSource['status'] = 'STORED',
  mode: MediaMode = 'copy',
): Map<string, PlannerSource> {
  return new Map(
    names.map((n) => [
      sup(n),
      {
        id: `src-${n}`,
        status,
        address: mode === 'link' ? sup(n) : status === 'STORED' ? ours(n) : null,
      },
    ]),
  );
}

const raw = (gallery: string[]) => ({
  images_by_kind: { model: gallery.slice(0, 2).map(sup), views: gallery.slice(2).map(sup) },
});
const variants = (colors: Record<string, string>) =>
  Object.entries(colors).map(([code, n]) => ({
    supplier_sku: `A-${code}`,
    color_code: code,
    state: 'ACTIVE',
    raw: { image: sup(n) },
  }));

function shop(
  images: Array<[string, boolean?]>,
  imageMap: Record<string, string> = {},
  status = 'DRAFT',
): MediaShopState {
  return {
    product_id: 'p1',
    status,
    images: images.map(([url, featured], i) => ({
      id: `img${i}`,
      url,
      sort_order: i,
      is_featured: featured === true,
    })),
    config: [
      { name: COLOR, style: 'color', values: ['Red', 'Blue'], imageMap },
      { name: 'Storlek', values: ['S'] },
    ],
  };
}

function input(over: Partial<MediaPlanInput> & {
  gallery?: string[];
  colors?: Record<string, string>;
  mode?: MediaMode;
}): MediaPlanInput {
  const mode = over.mode ?? 'copy';
  const gallery = over.gallery ?? ['g1', 'g2'];
  const colors = over.colors ?? { '01': 'c1', '02': 'c2' };
  const wanted = wantedMedia(
    { supplier_code: 'CA1', raw: raw(gallery) },
    variants(colors),
    { mode, gallery_cap: 8, hosts: ['static.gorfactory.es'], apiHosts: [] },
    over.applied ?? null,
  );
  return {
    mode,
    wanted,
    sources:
      over.sources ?? sources([...gallery, ...Object.values(colors)], 'STORED', mode),
    applied: null,
    lock: null,
    previous_hash: null,
    imported: {
      image_mode: 'none',
      color_option: COLOR,
      color_values: { '01': 'Red', '02': 'Blue' },
    },
    shop: shop([]),
    media_host_suffixes: ['.gorfactory.es'],
    removals_allowed: true,
    ...over,
  };
}

const writePlan = (o: ReturnType<typeof planModelMedia>) => {
  if (o.action !== 'WRITE') throw new Error(`expected WRITE, got ${o.action}`);
  return o.plan;
};

describe('planModelMedia (T-U5)', () => {
  it('first copy: appends the gallery, features the first, sets colour pictures', () => {
    const plan = writePlan(planModelMedia(input({})));
    expect(plan.gallery.add).toEqual([ours('g1'), ours('g2')]);
    expect(plan.gallery.feature_first).toBe(true);
    expect(plan.colors.set).toEqual({ Red: ours('c1'), Blue: ours('c2') });
    expect(plan.colors_before).toEqual({ Red: null, Blue: null });
    expect(plan.next_applied.gallery).toEqual([
      { url: ours('g1'), src: 'src-g1' },
      { url: ours('g2'), src: 'src-g2' },
    ]);
    expect(plan.next_applied.colors['01']).toEqual({ url: ours('c1'), src: 'src-c1' });
  });

  it('the same plan again with the stored hash is UNCHANGED (shop not compared)', () => {
    const first = writePlan(planModelMedia(input({})));
    const again = planModelMedia(
      input({ applied: first.next_applied, previous_hash: first.next_hash }),
    );
    expect(again.action).toBe('UNCHANGED');
  });

  it('copy mode waits while a wanted source is not fetched yet', () => {
    const src = sources(['g1', 'g2', 'c1', 'c2']);
    src.set(sup('g2'), { id: 'src-g2', status: 'PENDING', address: null });
    const o = planModelMedia(input({ sources: src }));
    expect(o.action).toBe('WAITING');
    if (o.action === 'WAITING') expect(o.pending).toBe(1);
  });

  it('a failed source is left out, the rest is written', () => {
    const src = sources(['g1', 'g2', 'c1', 'c2']);
    src.set(sup('g2'), { id: 'src-g2', status: 'FAILED', address: null });
    const plan = writePlan(planModelMedia(input({ sources: src })));
    expect(plan.gallery.add).toEqual([ours('g1')]);
  });

  it('an owner row is never touched; a removed sync row is remembered and not added again', () => {
    const first = writePlan(planModelMedia(input({})));
    // The owner deleted g1, added an own picture and set it featured.
    const o = planModelMedia(
      input({
        applied: first.next_applied,
        previous_hash: 'other',
        shop: shop(
          [['/uploads/products/own.webp', true], [ours('g2')]],
          { Red: ours('c1'), Blue: ours('c2') },
        ),
      }),
    );
    const plan = writePlan(o);
    expect(plan.gallery.add).toEqual([]);
    expect(plan.gallery.remove).toEqual([]);
    expect(plan.next_applied.dropped.gallery).toEqual(['src-g1']);
    expect(o.issues).toContainEqual({ code: 'MEDIA_OWNER_REMOVED', count: 1 });
  });

  it('a changed stored address replaces the row in place (order and featured kept)', () => {
    const first = writePlan(planModelMedia(input({})));
    const src = sources(['g1', 'g2', 'c1', 'c2']);
    src.set(sup('g1'), { id: 'src-g1', status: 'STORED', address: ours('g1-new') });
    const plan = writePlan(
      planModelMedia(
        input({
          sources: src,
          applied: first.next_applied,
          previous_hash: first.next_hash,
          shop: shop([[ours('g1'), true], [ours('g2')]], { Red: ours('c1'), Blue: ours('c2') }),
        }),
      ),
    );
    expect(plan.gallery.replace).toEqual([{ from: ours('g1'), to: ours('g1-new') }]);
    expect(plan.gallery.add).toEqual([]);
    expect(plan.gallery.remove).toEqual([]);
  });

  it('an address the supplier no longer lists is removed; kept when removals are not allowed', () => {
    const first = writePlan(planModelMedia(input({ gallery: ['g1', 'g2', 'g3'] })));
    const base = {
      gallery: ['g1', 'g2'],
      applied: first.next_applied,
      previous_hash: first.next_hash,
      shop: shop([[ours('g1'), true], [ours('g2')], [ours('g3')]], {
        Red: ours('c1'),
        Blue: ours('c2'),
      }),
    };
    const plan = writePlan(planModelMedia(input(base)));
    expect(plan.gallery.remove).toEqual([ours('g3')]);
    const held = planModelMedia(input({ ...base, removals_allowed: false }));
    if (held.action === 'WRITE') {
      expect(held.plan.gallery.remove).toEqual([]);
      expect(held.plan.next_applied.gallery.map((r) => r.url)).toContain(ours('g3'));
    } else {
      expect(held.action).toBe('UNCHANGED');
    }
  });

  it('a colour picture changed or deleted by the owner is the owner\'s from then on', () => {
    const first = writePlan(planModelMedia(input({})));
    const o = planModelMedia(
      input({
        applied: first.next_applied,
        previous_hash: 'other',
        shop: shop([[ours('g1'), true], [ours('g2')]], { Red: '/uploads/products/mine.webp' }),
      }),
    );
    const plan = writePlan(o);
    expect(plan.colors.set).toEqual({});
    expect(plan.colors.remove).toEqual([]);
    expect(plan.next_applied.dropped.colors).toEqual(['01', '02']);
  });

  it('a lock stops everything', () => {
    const o = planModelMedia(input({ lock: { at: '2026-12-10T00:00:00Z', by: 'u1' } }));
    expect(o.action).toBe('LOCKED');
  });

  it('adopts the rows the phase 2 pilot wrote with supplier addresses', () => {
    const o = planModelMedia(
      input({
        imported: {
          image_mode: 'supplier_url',
          color_option: COLOR,
          color_values: { '01': 'Red', '02': 'Blue' },
        },
        shop: shop([[sup('g1'), true], [sup('g2')], ['/uploads/products/own.webp']], {
          Red: sup('c1'),
        }),
      }),
    );
    const plan = writePlan(o);
    expect(plan.gallery.replace).toEqual([
      { from: sup('g1'), to: ours('g1') },
      { from: sup('g2'), to: ours('g2') },
    ]);
    expect(plan.gallery.remove).toEqual([]);
    expect(plan.colors.set).toEqual({ Red: ours('c1'), Blue: ours('c2') });
    expect(plan.colors_before).toEqual({ Red: sup('c1'), Blue: null });
  });

  it('"all pictures gone" waits for a second whole plan that agrees', () => {
    const first = writePlan(planModelMedia(input({})));
    const current = shop([[ours('g1'), true], [ours('g2')]], { Red: ours('c1'), Blue: ours('c2') });
    const once = planModelMedia(
      input({
        gallery: [],
        colors: {},
        sources: new Map(),
        applied: first.next_applied,
        previous_hash: first.next_hash,
        shop: current,
      }),
    );
    expect(once.action).toBe('WAITING');
    const ledger = once.action === 'WAITING' ? once.ledger! : null;
    expect(ledger?.empty_plans).toBe(1);
    const twice = writePlan(
      planModelMedia(
        input({
          gallery: [],
          colors: {},
          sources: new Map(),
          applied: ledger,
          previous_hash: first.next_hash,
          shop: current,
        }),
      ),
    );
    expect(twice.gallery.remove).toEqual([ours('g1'), ours('g2')]);
    expect(twice.colors.remove.sort()).toEqual(['Blue', 'Red']);
  });

  it('mode off removes every sync-owned reference and keeps owner pictures', () => {
    const first = writePlan(planModelMedia(input({})));
    const plan = writePlan(
      planModelMedia(
        input({
          mode: 'off',
          applied: first.next_applied as MediaApplied,
          previous_hash: first.next_hash,
          shop: shop([[ours('g1'), true], [ours('g2')], ['/uploads/products/own.webp']], {
            Red: ours('c1'),
            Blue: ours('c2'),
          }),
        }),
      ),
    );
    expect(plan.gallery.remove).toEqual([ours('g1'), ours('g2')]);
    expect(plan.colors.remove.sort()).toEqual(['Blue', 'Red']);
    expect(plan.next_applied.gallery).toEqual([]);
  });

  it('link mode points at the supplier addresses and never waits', () => {
    const src = sources(['g1', 'g2', 'c1', 'c2'], 'PENDING', 'link');
    const plan = writePlan(planModelMedia(input({ mode: 'link', sources: src })));
    expect(plan.gallery.add).toEqual([sup('g1'), sup('g2')]);
    expect(plan.colors.set).toEqual({ Red: sup('c1'), Blue: sup('c2') });
    expect(plan.next_applied.size_chart).toEqual([]);
  });

  it('link -> copy replaces only sync-owned addresses', () => {
    const linked = writePlan(
      planModelMedia(input({ mode: 'link', sources: sources(['g1', 'g2', 'c1', 'c2'], 'PENDING', 'link') })),
    );
    const plan = writePlan(
      planModelMedia(
        input({
          applied: linked.next_applied,
          previous_hash: linked.next_hash,
          shop: shop([[sup('g1'), true], [sup('g2')], ['/uploads/products/own.webp']], {
            Red: sup('c1'),
            Blue: sup('c2'),
          }),
        }),
      ),
    );
    expect(plan.gallery.replace).toEqual([
      { from: sup('g1'), to: ours('g1') },
      { from: sup('g2'), to: ours('g2') },
    ]);
    expect(plan.colors.set).toEqual({ Red: ours('c1'), Blue: ours('c2') });
  });

  it('guard facts count removals and a lost featured image', () => {
    const first = writePlan(planModelMedia(input({})));
    const o = planModelMedia(
      input({
        gallery: ['g2'],
        applied: first.next_applied,
        previous_hash: first.next_hash,
        shop: shop([[ours('g1'), true], [ours('g2')]], { Red: ours('c1'), Blue: ours('c2') }),
      }),
    );
    expect(o.guard).toEqual({
      had_media: true,
      sync_refs: 4,
      removed_refs: 1,
      loses_featured: true,
    });
  });

  it('a colour without an option value is reported, not written', () => {
    const o = planModelMedia(
      input({
        colors: { '01': 'c1', '09': 'c9' },
      }),
    );
    const plan = writePlan(o);
    expect(plan.colors.set).toEqual({ Red: ours('c1') });
    expect(o.issues).toContainEqual({ code: 'COLOR_VALUE_UNMAPPED', count: 1 });
  });
});
