import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { PublicStorage } from '../../storage/public-storage';
import { PublicMediaStore } from './media-store';
import { applyColorPlan } from './media-writer';
import type { MediaWritePlan } from './media-planner';

// The media store on local disk in a temp folder: keys only under the run's
// store prefix (T-I1 in code), put / exists / list / delete. Plus the pure
// imageMap merge of the shop writer.

const SHA = 'cd'.repeat(32);

describe('PublicMediaStore', () => {
  let dir: string;
  let store: PublicMediaStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'media-store-'));
    store = new PublicMediaStore(PublicStorage.local(dir));
  });
  afterEach(() => {
    // A fresh temp folder of this spec only (no link inside it).
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes, finds, lists and deletes under uploads/presized/<store>/', async () => {
    const key = store.keyFor('store-a', SHA, 640);
    expect(key).toBe(`uploads/presized/store-a/${'cd'.repeat(20)}-p1_w640.webp`);
    expect(await store.exists('store-a', key)).toBe(false);
    const url = await store.put('store-a', key, Buffer.from('RIFF....WEBP'));
    expect(url).toBe(`/${key}`);
    expect(existsSync(path.join(dir, 'presized', 'store-a', `${'cd'.repeat(20)}-p1_w640.webp`))).toBe(true);
    expect(await store.exists('store-a', key)).toBe(true);
    await store.put('store-b', store.keyFor('store-b', SHA, 320), Buffer.from('x'));
    const ctrl = new AbortController();
    expect(await store.list('store-a', ctrl.signal)).toEqual([key]);
    expect(await store.delete('store-a', key)).toBe('deleted');
    expect(await store.delete('store-a', key)).toBe('missing');
    expect(store.driver).toBe('local');
  });

  it('refuses any key outside the run store prefix', async () => {
    const foreign = store.keyFor('store-b', SHA, 640);
    await expect(store.put('store-a', foreign, Buffer.from('x'))).rejects.toThrow('Refused media key');
    await expect(store.exists('store-a', 'uploads/products/a.webp')).rejects.toThrow();
    await expect(store.delete('store-a', 'uploads/presized/store-a/../x.webp')).rejects.toThrow();
  });
});

describe('applyColorPlan (shop writer, imageMap merge)', () => {
  const plan = (over: Partial<MediaWritePlan>): MediaWritePlan => ({
    model_code: 'CA1',
    product_id: 'p1',
    gallery: { add: [], replace: [], remove: [], feature_first: false },
    colors: { set: {}, remove: [] },
    next_applied: {
      v: 1,
      mode: 'copy',
      gallery: [],
      colors: {},
      size_chart: [],
      dropped: { gallery: [], colors: [] },
      empty_plans: 0,
    },
    next_hash: 'h',
    color_option: 'Färg',
    colors_before: {},
    ...over,
  });
  const config = (imageMap?: Record<string, string>) => [
    { name: 'Färg', style: 'color', values: ['Red', 'Blue'], colorMap: { Red: '#f00' }, ...(imageMap ? { imageMap } : {}) },
    { name: 'Storlek', values: ['S'] },
  ];

  it('sets new entries and keeps every other key of the entry', () => {
    const r = applyColorPlan(config(), plan({ colors: { set: { Red: '/a.webp' }, remove: [] }, colors_before: { Red: null } }));
    expect(r?.changed).toBe(true);
    expect(r?.config[0]).toEqual({
      name: 'Färg',
      style: 'color',
      values: ['Red', 'Blue'],
      colorMap: { Red: '#f00' },
      imageMap: { Red: '/a.webp' },
    });
    expect(r?.config[1]).toEqual({ name: 'Storlek', values: ['S'] });
  });

  it('leaves an entry the owner changed after the plan was made', () => {
    const r = applyColorPlan(
      config({ Red: '/owner.webp' }),
      plan({ colors: { set: { Red: '/b.webp' }, remove: ['Blue'] }, colors_before: { Red: '/a.webp', Blue: '/c.webp' } }),
    );
    expect(r?.changed).toBe(false);
  });

  it('removes only an entry that still holds the run value', () => {
    const r = applyColorPlan(
      config({ Red: '/a.webp', Blue: '/owner.webp' }),
      plan({ colors: { set: {}, remove: ['Red', 'Blue'] }, colors_before: { Red: '/a.webp', Blue: '/c.webp' } }),
    );
    expect(r?.changed).toBe(true);
    expect((r?.config[0] as { imageMap: object }).imageMap).toEqual({ Blue: '/owner.webp' });
  });

  it('does nothing without a colour option or a config array', () => {
    expect(applyColorPlan(null, plan({}))).toBeNull();
    expect(applyColorPlan(config(), plan({ color_option: null }))).toBeNull();
  });
});
