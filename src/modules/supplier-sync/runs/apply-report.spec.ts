/*
 * Counters, the stored state and the report blocks of the import writer
 * (PHASE2-DESIGN 9.1, 11).
 */
import { REPORT_MAX_BYTES } from '../supplier-sync.constants';
import type { ApplyPreviewBlock } from '../apply/apply.types';
import { basePlan, createPlan } from './apply-fakes.mockspec';
import {
  PreviewCollector,
  TX_BUCKET_BOUNDS_MS,
  attachPreview,
  buildPreviewBlock,
  durationStats,
  emptyApplyState,
  emptyHistogram,
  recordDuration,
  restoreApplyCursor,
  restoreApplyState,
} from './apply-report';

describe('apply report', () => {
  it('counts plans by action, variants, links, locks and skip reasons', () => {
    const c = new PreviewCollector();
    c.addPlan(createPlan('A'));
    c.addPlan(
      basePlan('B', {
        action: 'UPDATE',
        write: true,
        variants: {
          create: [],
          activate: [{ variant_id: 'v1', supplier_sku: 's1' }],
          deactivate: [
            { variant_id: 'v2', supplier_sku: 's2' },
            { variant_id: 'v3', supplier_sku: 's3' },
          ],
          relink: [{ variant_id: 'v4', supplier_sku: 's4' }],
        },
        links: { add: [], remove: ['c1'] },
        locks_new: ['title', 'status'],
      }),
    );
    c.addPlan(
      basePlan('C', { action: 'SKIP', skip_reason: 'MODEL_TOO_LARGE' }),
    );
    c.addPlan(basePlan('D'));
    c.addCollections({
      items: [
        { action: 'CREATE' },
        { action: 'UPDATE' },
        { action: 'NONE' },
        { action: 'ADOPT' },
      ] as never,
      targets: [],
      issues: [
        {
          level: 'INFO',
          code: 'CATEGORY_DEPTH_FLATTENED',
          ref: '77',
          message: 'x',
        },
      ],
    });
    expect(c.counts).toEqual({
      models: {
        CREATE: 1,
        UPDATE: 1,
        UNCHANGED: 1,
        SKIP: 1,
        ARCHIVE: 0,
        RESTORE: 0,
      },
      skipped: { MODEL_TOO_LARGE: 1 },
      variants: { create: 2, activate: 1, deactivate: 2, relink: 1 },
      collections: { create: 1, update: 1 },
      links: { add: 1, remove: 1 },
      locks: { title: 1, status: 1 },
      publish: 0,
    });
    expect(c.issues).toEqual({ CATEGORY_DEPTH_FLATTENED: 1 });
  });

  it('samples at most 20 models, changed ones first', () => {
    const c = new PreviewCollector();
    for (let i = 0; i < 30; i++) c.addPlan(basePlan(`U${i}`));
    for (let i = 0; i < 5; i++) c.addPlan(createPlan(`C${i}`));
    const samples = c.samples();
    expect(samples).toHaveLength(20);
    expect(samples.slice(0, 5).map((s) => s.action)).toEqual(
      Array(5).fill('CREATE'),
    );
    expect(samples[5].supplier_code).toBe('U0');
  });

  describe('preview in the dry run report', () => {
    const block = (samples: number): ApplyPreviewBlock => {
      const c = new PreviewCollector();
      for (let i = 0; i < samples; i++) {
        c.addPlan({
          ...createPlan(`C${i}`),
          preview: {
            before: null,
            after: {
              title: 'x'.repeat(300),
              status: 'DRAFT',
              variants: 2,
              active_variants: 2,
              colors: [],
              sizes: [],
              links: 1,
            },
          },
        });
      }
      return buildPreviewBlock({
        options: {
          source: 'fetch',
          model_codes: null,
          origin: null,
          image_mode: 'none',
          publish: 'never',
          refresh_text: false,
        },
        text_lang: 'en-GB',
        text_lang_is_primary: false,
        ledger_run_id: 'run-1',
        collector: c,
        guards: [{ code: 'GUARD_APP_OFF', blocking: false, detail: {} }],
      });
    };

    it('is an additive key and the size is counted again', () => {
      const out = attachPreview({ v: 2, counts: { models: 3 } }, block(3));
      expect(out.report.counts).toEqual({ models: 3 });
      expect(
        (out.report.apply_preview as ApplyPreviewBlock).samples,
      ).toHaveLength(3);
      expect(out.bytes).toBe(Buffer.byteLength(JSON.stringify(out.report)));
    });

    it('drops the samples, never the counts or the guards, at the size cap', () => {
      const filler = 'y'.repeat(REPORT_MAX_BYTES - 3000);
      const out = attachPreview({ v: 2, filler }, block(20));
      const preview = out.report.apply_preview as ApplyPreviewBlock;
      expect(preview.samples).toEqual([]);
      expect(preview.counts.models.CREATE).toBe(20);
      expect(preview.guards).toHaveLength(1);
      expect(preview.blocking).toBe(false);
    });

    it('removes what PostgreSQL refuses from sample text', () => {
      const b = block(1);
      if (b.samples[0].after) b.samples[0].after.title = 'Bea\u0000gle';
      const out = attachPreview({ v: 2 }, b);
      expect(JSON.stringify(out.report)).not.toContain('\\u0000');
    });
  });

  describe('transaction durations', () => {
    it('answers zero without a transaction', () => {
      expect(durationStats(emptyHistogram())).toEqual({
        n: 0,
        p50: 0,
        p95: 0,
        max: 0,
      });
    });

    it('gives p50 / p95 as bucket bounds, never above the maximum', () => {
      const h = emptyHistogram();
      for (let i = 0; i < 90; i++) recordDuration(h, 12);
      for (let i = 0; i < 9; i++) recordDuration(h, 120);
      recordDuration(h, 1234);
      expect(durationStats(h)).toEqual({
        n: 100,
        p50: 20,
        p95: 150,
        max: 1234,
      });
      const one = emptyHistogram();
      recordDuration(one, 3);
      expect(durationStats(one)).toEqual({ n: 1, p50: 3, p95: 3, max: 3 });
    });

    it('keeps a duration above the last bound', () => {
      const h = emptyHistogram();
      recordDuration(h, 60_000);
      expect(h.buckets[TX_BUCKET_BOUNDS_MS.length]).toBe(1);
      expect(durationStats(h).p95).toBe(60_000);
    });
  });

  describe('stored state', () => {
    it('round-trips through JSON', () => {
      const state = emptyApplyState('run-1');
      state.variants.create = 7;
      state.locks.title = 2;
      state.stage_ms.products = 1500;
      state.public_changed = true;
      recordDuration(state.tx, 40);
      const restored = restoreApplyState(JSON.parse(JSON.stringify(state)));
      expect(restored).toEqual(state);
    });

    it('is absent until stage B stored it', () => {
      expect(restoreApplyState(undefined)).toBeNull();
      expect(restoreApplyState({ v: 1 })).toBeNull();
      expect(restoreApplyState({ v: 2, ledger_run_id: 'r' })).toBeNull();
    });

    it('counts a crash inside a marked batch as a public write', () => {
      const state = emptyApplyState('run-1');
      state.public_pending = true;
      const restored = restoreApplyState(JSON.parse(JSON.stringify(state)));
      expect(restored).toMatchObject({
        public_changed: true,
        public_pending: false,
      });
    });

    it('starts unreadable counters at zero', () => {
      const restored = restoreApplyState({
        v: 1,
        ledger_run_id: 'r',
        variants: { create: 'many' },
        tx: { n: -4, buckets: 'x' },
        retries: Number.NaN,
      });
      expect(restored?.variants.create).toBe(0);
      expect(restored?.tx).toEqual(emptyHistogram());
      expect(restored?.retries).toBe(0);
    });
  });

  it('reads the cursor of stage B and starts at the plan for anything else', () => {
    expect(restoreApplyCursor(null)).toEqual({ stage: 'plan' });
    // What the fetch stages leave behind is not a stage B cursor.
    expect(
      restoreApplyCursor({ stage: 'details', batch_i: 3, codes: [] }),
    ).toEqual({
      stage: 'plan',
    });
    expect(restoreApplyCursor({ stage: 'collections' })).toEqual({
      stage: 'collections',
    });
    expect(
      restoreApplyCursor({ stage: 'products', batch_i: 2, total: 60 }),
    ).toEqual({ stage: 'products', batch_i: 2, total: 60 });
    expect(restoreApplyCursor({ stage: 'finalize', total: 60 })).toEqual({
      stage: 'finalize',
      total: 60,
    });
    expect(restoreApplyCursor({ stage: 'report', total: 60 })).toEqual({
      stage: 'report',
      total: 60,
    });
  });
});
