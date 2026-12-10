import { wantedMedia, wantedUrls, type WantedSettings } from './media-wanted';
import type { MediaApplied } from './media.types';

// T-U1: order and caps per kind, main image, fallback to the first colour,
// one picture per colour, inactive colours, refused addresses, the 70 cap.

const H = 'https://static.gorfactory.es/images/models';
const img = (name: string) => `${H}/${name}.jpg`;
const SETTINGS: WantedSettings = {
  mode: 'copy',
  gallery_cap: 8,
  hosts: ['static.gorfactory.es'],
  apiHosts: ['clientsws.gorfactory.es'],
};

const model = (raw: Record<string, unknown>) => ({ supplier_code: 'CA6424', raw });
const variant = (
  sku: string,
  color: string | null,
  image: string | null,
  state = 'ACTIVE',
  extra: Record<string, unknown> = {},
) => ({ supplier_sku: sku, color_code: color, state, raw: { image, ...extra } });

describe('wantedMedia (T-U1)', () => {
  it('takes the gallery in kind order with per-kind caps and drops duplicates', () => {
    const w = wantedMedia(
      model({
        images_by_kind: {
          child: [img('c1')],
          other: [img('o1'), img('o2'), img('o3')],
          details: [img('d1'), img('d2'), img('d3'), img('d4')],
          views: [img('v1'), img('m1')],
          model: [img('m1'), img('m2'), img('m3')],
        },
      }),
      [],
      SETTINGS,
    );
    expect(w.gallery.map((g) => g.url)).toEqual([
      img('m1'),
      img('m2'),
      img('v1'),
      img('d1'),
      img('d2'),
      img('d3'),
      img('o1'),
      img('o2'),
    ]);
    expect(w.gallery.map((g) => g.position)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(w.gallery[0].gallery_kind).toBe('model');
  });

  it('link mode caps the gallery at 5', () => {
    const w = wantedMedia(
      model({ images_by_kind: { model: [img('m1'), img('m2')], views: [1, 2, 3, 4].map((i) => img(`v${i}`)) } }),
      [],
      { ...SETTINGS, mode: 'link' },
    );
    expect(w.gallery).toHaveLength(5);
  });

  it('one picture per colour: first ACTIVE variant in item-code order; differing pictures flagged', () => {
    const w = wantedMedia(
      model({ images_by_kind: { model: [img('m1')] } }),
      [
        variant('CA6424-02-M', '02', img('p02m')),
        variant('CA6424-01-S', '01', img('p01s')),
        variant('CA6424-01-M', '01', img('p01m')),
        variant('CA6424-03-S', '03', null),
        variant('CA6424-03-M', '03', img('p03m')),
      ],
      SETTINGS,
    );
    expect(w.colors.map((c) => [c.color_code, c.url])).toEqual([
      ['01', img('p01m')],
      ['02', img('p02m')],
      ['03', img('p03m')],
    ]);
    expect(w.color_varies).toBe(true);
  });

  it('a colour with only inactive variants is kept only when the run wrote it before', () => {
    const variants = [
      variant('A-01', '01', img('p01')),
      variant('A-02', '02', img('p02'), 'MISSING'),
    ];
    const none = wantedMedia(model({}), variants, SETTINGS);
    expect(none.colors.map((c) => c.color_code)).toEqual(['01']);
    const prev: MediaApplied = {
      v: 1,
      mode: 'copy',
      gallery: [],
      colors: { '02': { url: '/uploads/presized/s/x-p1_w640.webp', src: 's2' } },
      size_chart: [],
      dropped: { gallery: [], colors: [] },
      empty_plans: 0,
    };
    const kept = wantedMedia(model({}), variants, SETTINGS, prev);
    expect(kept.colors.map((c) => c.color_code)).toEqual(['01', '02']);
  });

  it('falls back to the first colour as the only gallery entry', () => {
    const w = wantedMedia(model({}), [variant('A-01', '01', img('p01'))], SETTINGS);
    expect(w.gallery).toEqual([{ role: 'gallery', url: img('p01'), position: 0 }]);
  });

  it('size chart in copy mode only, at most two', () => {
    const raw = { measure_images: [img('s1'), img('s2'), img('s3')] };
    expect(wantedMedia(model(raw), [], SETTINGS).size_chart).toHaveLength(2);
    expect(wantedMedia(model(raw), [], { ...SETTINGS, mode: 'link' }).size_chart).toHaveLength(0);
  });

  it('counts refused addresses and swatches, never wants them', () => {
    const w = wantedMedia(
      model({
        images_by_kind: {
          model: [
            'https://evil.test/a.jpg',
            'http://static.gorfactory.es/a.jpg',
            'https://clientsws.gorfactory.es/a.jpg',
            img('ok'),
          ],
        },
      }),
      [variant('A-01', '01', null, 'ACTIVE', { color_swatch_url: img('sw') })],
      SETTINGS,
    );
    expect(w.refused).toBe(3);
    expect(w.gallery.map((g) => g.url)).toEqual([img('ok')]);
    expect(w.swatch_images).toBe(1);
    expect(wantedUrls(w)).not.toContain(img('sw'));
  });

  it('cuts at 70 distinct addresses: size chart first, then colours from the end', () => {
    const variants = Array.from({ length: 60 }, (_x, i) => {
      const c = String(i).padStart(2, '0');
      return variant(`A-${c}`, c, img(`col${c}`));
    });
    const w = wantedMedia(
      model({
        images_by_kind: {
          model: [img('m1'), img('m2')],
          views: [1, 2, 3, 4].map((i) => img(`v${i}`)),
          details: [1, 2, 3].map((i) => img(`d${i}`)),
          other: [img('o1'), img('o2')],
          child: [img('c1')],
        },
        measure_images: [img('s1'), img('s2')],
      }),
      variants,
      { ...SETTINGS, gallery_cap: 12 },
    );
    expect(w.capped).toBe(true);
    expect(w.size_chart).toHaveLength(0);
    expect(new Set(wantedUrls(w)).size).toBe(70);
    expect(w.gallery).toHaveLength(12);
    // 12 + 60 + 2 = 74: both size charts, then the last two colours go.
    expect(w.colors).toHaveLength(58);
    expect(w.colors[57].color_code).toBe('57');
  });
});
