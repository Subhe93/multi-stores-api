/*
 * The apply executor on in-memory fakes (PHASE2-DESIGN 5.5, 6, 9, 10 and
 * section 21: R1, R2, R3, R6, R12, R14). The planner and the writers are
 * scripts here; their own specs prove them. This file proves what the
 * executor owns: the stage order, executing from `options.queued`, the
 * guards, the retry rule, the resume point, the listing index calls and the
 * single revalidation of a run.
 */
import {
  ApplyLockTimeoutError,
  ApplyRunLostError,
  type ApplyReportBlock,
} from '../apply/apply.types';
import { APPLY_BATCH_MODELS } from '../apply/apply.constants';
import { SupplierError } from '../connectors/supplier-errors';
import { allStrings } from '../testing/supplier-harness.mockspec';
import {
  CATEGORY_ID,
  CREATOR_ID,
  READ_ID,
  RUN_ID,
  basePlan,
  createPlan,
  goodRead,
  harness,
  ledgerModel,
  shopProduct,
} from './apply-fakes.mockspec';
import type { ApplyRunState } from './apply-report';
import { RunLostError } from './dry-run.executor';

const applyBlock = (report: Record<string, unknown> | null) =>
  (report as { apply: ApplyReportBlock }).apply;

describe('ApplyExecutor', () => {
  describe('stages of an apply from the ledger', () => {
    it('plans, writes collections, then products in batches of 25, then finalizes', async () => {
      const h = harness(60);
      const result = await h.executor.execute(h.run());

      expect(result.status).toBe('SUCCEEDED');
      expect(result.error).toBeNull();
      // No supplier call for `source: 'ledger'`.
      expect(h.dryRun.calls).toHaveLength(0);
      // One transaction per model, in ledger order.
      expect(h.writer.executed.map((p) => p.supplier_code)).toEqual(
        h.store.models.map((m) => m.supplier_code),
      );
      // Batches of 25: three reads of shop state in the products stage
      // (after the three of the plan stage).
      expect(h.shop.reads.map((r) => r.length)).toEqual([
        25, 25, 10, 25, 25, 10,
      ]);
      expect(h.writer.marked).toHaveLength(3);
      const stages = h.store.commits
        .filter((c) => c.cursor)
        .map((c) => c.cursor?.stage);
      expect(stages).toEqual([
        'plan',
        'collections',
        'products',
        'products',
        'products',
        'products',
        'finalize',
        'report',
      ]);
      expect(
        h.store.commits.filter((c) => c.cursor).map((c) => c.cursor),
      ).toContainEqual({
        stage: 'products',
        batch_i: 2,
        total: 60,
      });
      const block = applyBlock(result.report);
      expect(block.models.CREATE).toBe(60);
      expect(block.variants.create).toBe(120);
      expect(block.links.added).toBe(60);
      expect(block.tx_ms.n).toBe(60);
      expect(block.ledger_run_id).toBe(READ_ID);
      // Drafts only: nothing public, no index call, no revalidation.
      expect(h.listing.calls).toEqual([]);
      expect(h.revalidation.calls).toEqual([]);
      expect(block.revalidations).toBe(0);
    });

    it('pauses between two model transactions with the queued pause', async () => {
      const h = harness(3);
      await h.executor.execute(h.run({ queued: { write_pause_ms: 70 } }));
      expect(h.sleeps).toEqual([70, 70, 70]);
    });

    it('a second run over the same ledger writes nothing', async () => {
      const h = harness(30);
      await h.executor.execute(h.run());
      const written = h.writer.executed.length;
      h.store.commits = [];
      const again = await h.executor.execute(h.run({ id: 'run-apply-2' }));
      expect(again.status).toBe('SUCCEEDED');
      expect(h.writer.executed).toHaveLength(written);
      expect(
        h.writer.marked.flat().filter((o) => o.action === 'UNCHANGED'),
      ).toHaveLength(30);
    });

    it('reads only models the qualifying read saw, or that have a product (R2)', async () => {
      const h = harness(2);
      // A stale row of another read without a product: never planned.
      h.store.models.push(
        ledgerModel('STALE', { last_seen_run_id: 'old-read' }),
      );
      // A model the supplier dropped that is imported: still planned.
      h.store.models.push(
        ledgerModel('GONE', {
          last_seen_run_id: 'old-read',
          state: 'MISSING',
          product_id: 'p-GONE',
        }),
      );
      h.shop.products.set('GONE', shopProduct('GONE'));
      await h.executor.execute(h.run());
      const planned = new Set(
        h.planner.inputs.map((i) => i.model.supplier_code),
      );
      expect(planned.has('STALE')).toBe(false);
      expect(planned.has('GONE')).toBe(true);
      expect(h.planner.settings().ledger_run_id).toBe(READ_ID);
    });

    it('limits the run to the allowlist and the origin', async () => {
      const h = harness(5);
      h.store.models[4].origin = 'stamina';
      await h.executor.execute(
        h.run({ options: { model_codes: ['M001', 'M004'], origin: 'roly' } }),
      );
      expect(h.writer.executed.map((p) => p.supplier_code)).toEqual(['M001']);
    });
  });

  describe('settings (R3)', () => {
    it('executes from options.queued, never from the live connection row', async () => {
      const h = harness(1);
      await h.executor.execute(h.run());
      const settings = h.planner.settings();
      expect(settings.platform_category_id).toBe(CATEGORY_ID);
      expect(settings.exclude_outlet).toBe(true);
      expect(settings.scope).toMatchObject({
        run_id: RUN_ID,
        creator_id: CREATOR_ID,
        connector_key: 'roly',
        primary_locale: 'sv',
      });
      expect(settings.media_host_suffixes).toEqual(['.gorfactory.es']);
      // The pause of the live row (1999) is not used.
      expect(h.sleeps).toEqual([50]);
    });

    it('fails a run that does not record its queued settings', async () => {
      const h = harness(1);
      const input = h.run();
      input.run.options = { source: 'ledger' };
      const result = await h.executor.execute(input);
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^SUPPLIER_RUN_OPTIONS_INVALID/);
      expect(h.writer.executed).toHaveLength(0);
    });

    it('writes the text language of the store when the ledger holds it', async () => {
      const h = harness(1);
      await h.executor.execute(
        h.run({ queued: { source_langs: ['en-GB', 'sv-SE'] } }),
      );
      expect(h.planner.settings().text_lang).toBe('sv-SE');
      expect(h.planner.settings().text_lang_is_primary).toBe(true);

      const other = harness(1);
      await other.executor.execute(other.run());
      expect(other.planner.settings().text_lang).toBe('en-GB');
      expect(other.planner.settings().text_lang_is_primary).toBe(false);
    });

    it('refuses a full import while the payload shapes are only documented', async () => {
      const h = harness(1);
      const result = await h.executor.execute(
        h.run({ queued: { shapes_source: 'documented' } }),
      );
      expect(result.error).toMatch(/^SUPPLIER_SHAPES_UNVERIFIED/);
      expect(h.planner.inputs).toHaveLength(0);

      const pilot = harness(1);
      const ok = await pilot.executor.execute(
        pilot.run({
          queued: { shapes_source: 'documented' },
          options: { model_codes: ['M000'] },
        }),
      );
      expect(ok.status).toBe('SUCCEEDED');
    });

    it('allows supplier image addresses only for a small allowlist on a store that is not public (R12)', async () => {
      const images = async (
        options: Record<string, unknown>,
        live: boolean,
      ) => {
        const h = harness(1);
        if (h.store.storeFacts) h.store.storeFacts.live = live;
        await h.executor.execute(h.run({ options }));
        return h.planner.settings().images_allowed;
      };
      const few = { image_mode: 'supplier_url', model_codes: ['M000'] };
      expect(await images(few, false)).toBe(true);
      expect(await images(few, true)).toBe(false);
      expect(await images({ image_mode: 'supplier_url' }, false)).toBe(false);
      expect(await images({ model_codes: ['M000'] }, false)).toBe(false);
      const many = Array.from({ length: 51 }, (_x, i) => `X${i}`).concat(
        'M000',
      );
      expect(
        await images({ image_mode: 'supplier_url', model_codes: many }, false),
      ).toBe(false);
    });
  });

  describe('archive permission (R1)', () => {
    const allowed = async (
      read: Parameters<typeof goodRead>[0],
      previous: Parameters<typeof goodRead>[0] | null,
    ) => {
      const h = harness(1);
      h.store.reads.set(READ_ID, goodRead(read));
      h.store.previous = previous === null ? null : goodRead(previous);
      await h.executor.execute(h.run());
      return h.planner.inputs.length
        ? h.planner.settings().archive_allowed
        : null;
    };

    it('needs two whole production reads that both finished their sweep', async () => {
      expect(await allowed({}, {})).toBe(true);
      // The first whole read ever: nothing before it.
      expect(await allowed({}, null)).toBe(false);
      expect(await allowed({}, { sweep: 'short_list' })).toBe(false);
      expect(await allowed({ sweep: 'settings_changed' }, {})).toBe(false);
      expect(await allowed({}, { environment: 'development' })).toBe(false);
    });

    it('never archives on a list that is close to half of the one before', async () => {
      expect(await allowed({ listed: 21 }, { listed: 40 })).toBe(true);
      // Under half: the run is stopped by the guard, nothing is planned.
      expect(await allowed({ listed: 19 }, { listed: 40 })).toBeNull();
    });
  });

  describe('guards: stop before the first shop write', () => {
    const blocked = async (
      arrange: (h: ReturnType<typeof harness>) => void,
      options: Record<string, unknown> = {},
    ) => {
      const h = harness(3);
      arrange(h);
      const result = await h.executor.execute(h.run(options));
      expect(result.status).toBe('FAILED');
      expect(h.writer.executed).toHaveLength(0);
      expect(h.collections.applied).toBe(0);
      expect(h.revalidation.calls).toEqual([]);
      return { h, result };
    };

    it('a ledger filled from the test system', async () => {
      const { h, result } = await blocked((x) =>
        x.store.reads.set(READ_ID, goodRead({ environment: 'development' })),
      );
      expect(result.error).toMatch(/^GUARD_ENV_DEVELOPMENT:/);
      expect(h.store.issues().map((i) => i.code)).toEqual([
        'GUARD_ENV_DEVELOPMENT',
      ]);
      expect(
        applyBlock(result.report).guards.find((g) => g.blocking)?.code,
      ).toBe('GUARD_ENV_DEVELOPMENT');
    });

    it('settings queued for the test system', async () => {
      const { result } = await blocked(() => undefined, {
        queued: { environment: 'development' },
      });
      expect(result.error).toMatch(/^GUARD_ENV_DEVELOPMENT:/);
    });

    it.each([
      ['a read with a model limit', { whole: false, sweep: 'model_limit' }],
      ['a short list', { sweep: 'short_list' }],
      ['an empty list', { sweep: 'empty_list', listed: 0 }],
      ['too many models not returned', { sweep: 'not_returned' }],
      ['a read that did not succeed', { succeeded: false }],
    ])('a ledger that is not one whole finished read: %s', async (_n, read) => {
      const { result } = await blocked((x) =>
        x.store.reads.set(READ_ID, goodRead(read)),
      );
      expect(result.error).toMatch(/^GUARD_LEDGER_UNQUALIFIED:/);
    });

    it('a read that is not a run of the connection', async () => {
      const { result } = await blocked((x) => x.store.reads.delete(READ_ID));
      expect(result.error).toMatch(/^GUARD_LEDGER_UNQUALIFIED:/);
    });

    it('a ledger another fetch wrote to after the named read', async () => {
      const { result } = await blocked((x) => {
        x.store.fetchedLater = true;
      });
      expect(result.error).toMatch(/^GUARD_LEDGER_UNQUALIFIED:/);
    });

    it('a model list under half of the one before', async () => {
      const { result } = await blocked((x) => {
        x.store.reads.set(READ_ID, goodRead({ listed: 19 }));
        x.store.previous = goodRead({ listed: 40 });
      });
      expect(result.error).toMatch(/^GUARD_SHORT_LIST:/);
    });

    it('the app no longer in effect', async () => {
      const { result } = await blocked((x) => {
        x.gate.value = 'app_off';
      });
      expect(result.error).toMatch(/^GUARD_APP_OFF:/);
    });

    it.each([
      [
        'no store row',
        (x: ReturnType<typeof harness>) => (x.store.storeFacts = null),
      ],
      [
        'no primary language',
        (x: ReturnType<typeof harness>) => {
          if (x.store.storeFacts) x.store.storeFacts.primary_locale = null;
        },
      ],
      [
        'an inactive platform category',
        (x: ReturnType<typeof harness>) => (x.store.categoryOk = false),
      ],
    ])('a store that cannot be read: %s', async (_n, arrange) => {
      const { result, h } = await blocked(arrange);
      expect(result.error).toMatch(/^GUARD_STORE_UNREADABLE:/);
      expect(h.planner.inputs).toHaveLength(0);
    });

    it('more than a tenth of the imported models archived', async () => {
      const { result } = await blocked((x) => {
        for (let i = 0; i < 120; i++) {
          const code = `I${i}`;
          x.store.models.push(ledgerModel(code, { product_id: `p-${code}` }));
          x.shop.products.set(code, shopProduct(code));
        }
        x.planner.script = (input) =>
          input.model.supplier_code.startsWith('I1')
            ? basePlan(input.model.supplier_code, {
                action: 'ARCHIVE',
                write: true,
              })
            : basePlan(input.model.supplier_code);
      });
      expect(result.error).toMatch(/^GUARD_DEACTIVATION_SHARE:/);
    });

    it('an empty ledger', async () => {
      const { result } = await blocked((x) => {
        x.store.models = [];
      });
      expect(result.error).toMatch(/^GUARD_EMPTY_LEDGER:/);
    });

    it('is judged again on a resumed attempt', async () => {
      const h = harness(30);
      h.tuning.afterBatch = () => {
        h.abort.abort('shutdown');
      };
      await expect(h.executor.execute(h.run())).rejects.toBeInstanceOf(
        SupplierError,
      );
      const before = h.writer.executed.length;
      const stored = h.store.stored();
      const resumed = harness(0);
      resumed.store.models = h.store.models;
      resumed.store.reads.set(READ_ID, goodRead());
      resumed.gate.value = 'app_off';
      const result = await resumed.executor.execute(
        resumed.run({ cursor: stored.cursor, stats: stored.stats }),
      );
      expect(before).toBe(25);
      expect(result.error).toMatch(/^GUARD_APP_OFF:/);
      expect(resumed.writer.executed).toHaveLength(0);
    });
  });

  describe('source: fetch', () => {
    it('reads the supplier first, then writes from the rows of this run', async () => {
      const h = harness(2);
      for (const m of h.store.models) m.last_seen_run_id = RUN_ID;
      h.store.previous = goodRead();
      const result = await h.executor.execute(
        h.run({
          options: { source: 'fetch' },
          queued: { ledger_run_id: null },
        }),
      );
      expect(result.status).toBe('SUCCEEDED');
      expect(h.dryRun.calls).toHaveLength(1);
      expect(h.planner.settings().ledger_run_id).toBe(RUN_ID);
      expect(h.planner.settings().archive_allowed).toBe(true);
      expect(h.writer.executed).toHaveLength(2);
      // The first commit of stage B stores its state with its first cursor.
      expect(h.store.commits[0].cursor).toEqual({ stage: 'plan' });
      expect(h.store.commits[0].stats.apply?.ledger_run_id).toBe(RUN_ID);
      const report = result.report as Record<string, unknown>;
      expect(report.fetch).toMatchObject({ listed: 40, missing_sweep: 'done' });
    });

    it('does not read the supplier again once stage B has started', async () => {
      const h = harness(30);
      for (const m of h.store.models) m.last_seen_run_id = RUN_ID;
      h.tuning.afterBatch = () => h.abort.abort('shutdown');
      const options = { source: 'fetch' };
      await expect(
        h.executor.execute(h.run({ options })),
      ).rejects.toBeInstanceOf(SupplierError);
      const stored = h.store.stored();
      const again = harness(0);
      again.store.models = h.store.models;
      again.shop.products = h.shop.products;
      const result = await again.executor.execute(
        again.run({ options, cursor: stored.cursor, stats: stored.stats }),
      );
      expect(result.status).toBe('SUCCEEDED');
      expect(again.dryRun.calls).toHaveLength(0);
      expect(again.writer.executed).toHaveLength(5);
    });

    it('a failed read ends the run without a shop write and without the dry run report', async () => {
      const h = harness(2);
      h.dryRun.result = {
        status: 'FAILED',
        error: 'SUPPLIER_UNAVAILABLE: the supplier did not answer',
      };
      const result = await h.executor.execute(
        h.run({ options: { source: 'fetch' } }),
      );
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^SUPPLIER_UNAVAILABLE/);
      expect(result.report).toBeNull();
      expect(h.planner.inputs).toHaveLength(0);
    });

    it('a read with a model limit does not qualify', async () => {
      const h = harness(2);
      for (const m of h.store.models) m.last_seen_run_id = RUN_ID;
      h.dryRun.stats.missing_sweep = 'model_limit';
      const result = await h.executor.execute(
        h.run({ options: { source: 'fetch', model_limit: 30 } }),
      );
      expect(result.error).toMatch(/^GUARD_LEDGER_UNQUALIFIED:/);
      expect(h.writer.executed).toHaveLength(0);
    });

    it('needs the supplier login', async () => {
      const h = harness(1);
      const input = h.run({ options: { source: 'fetch' } });
      input.creds = null;
      const result = await h.executor.execute(input);
      expect(result.error).toMatch(/^SUPPLIER_NO_CREDENTIALS/);
      expect(h.dryRun.calls).toHaveLength(0);
    });
  });

  describe('retry and failure streak (design section 6)', () => {
    it('plans and tries a model once more after a lock timeout', async () => {
      const h = harness(3);
      h.writer.answers.set('M001', [{ ok: false, code: 'WRITE_LOCK_TIMEOUT' }]);
      const result = await h.executor.execute(h.run());
      expect(result.status).toBe('SUCCEEDED');
      expect(h.writer.executed.map((p) => p.supplier_code)).toEqual([
        'M000',
        'M001',
        'M001',
        'M002',
      ]);
      // 2 s before the second try, then the pause.
      expect(h.sleeps).toEqual([50, 2000, 50, 50]);
      const block = applyBlock(result.report);
      expect(block.retries).toBe(1);
      expect(block.lock_timeouts).toBe(0);
      expect(block.models.CREATE).toBe(3);
    });

    it('records a model that fails twice and goes on', async () => {
      const h = harness(3);
      h.writer.answers.set('M001', [
        { ok: false, code: 'WRITE_LOCK_TIMEOUT' },
        { ok: false, code: 'WRITE_LOCK_TIMEOUT' },
      ]);
      const result = await h.executor.execute(h.run());
      expect(result.status).toBe('SUCCEEDED');
      const block = applyBlock(result.report);
      expect(block.models).toMatchObject({ CREATE: 2, ERROR: 1 });
      expect(block.lock_timeouts).toBe(1);
      const issue = h.store
        .issues()
        .find((i) => i.code === 'WRITE_LOCK_TIMEOUT');
      expect(issue).toMatchObject({ level: 'WARN', ref: 'M001' });
    });

    it('does not retry another failure and names only the error class', async () => {
      const h = harness(2);
      h.writer.answers.set('M000', [{ ok: false, code: 'WRITE_FAILED' }]);
      const result = await h.executor.execute(h.run());
      expect(result.status).toBe('SUCCEEDED');
      expect(h.writer.executed.map((p) => p.supplier_code)).toEqual([
        'M000',
        'M001',
      ]);
      const issue = h.store.issues().find((i) => i.code === 'WRITE_FAILED');
      expect(issue?.message).toContain('FakeError');
    });

    it('skips the second try when the fresh plan has nothing to write', async () => {
      const h = harness(1);
      h.writer.answers.set('M000', [{ ok: false, code: 'WRITE_LOCK_TIMEOUT' }]);
      let plans = 0;
      h.planner.script = (input) => {
        plans += 1;
        // Plan stage, products stage, then the second look.
        return plans < 3
          ? createPlan(input.model.supplier_code)
          : basePlan(input.model.supplier_code);
      };
      const result = await h.executor.execute(h.run());
      expect(h.writer.executed).toHaveLength(1);
      expect(applyBlock(result.report).models.UNCHANGED).toBe(1);
    });

    it('fails the run after ten models in a row that could not be written', async () => {
      const h = harness(30);
      for (const m of h.store.models) {
        h.writer.answers.set(m.supplier_code, [
          { ok: false, code: 'WRITE_LOCK_TIMEOUT' },
          { ok: false, code: 'WRITE_LOCK_TIMEOUT' },
        ]);
      }
      const result = await h.executor.execute(h.run());
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^WRITE_LOCK_TIMEOUT: 10 models in a row/);
      // Ten models, two tries each; the rest was never tried.
      expect(h.writer.executed).toHaveLength(20);
      expect(applyBlock(result.report).models.ERROR).toBe(10);
    });

    it('a model that is written resets the streak', async () => {
      const h = harness(30);
      h.store.models.forEach((m, i) => {
        if (i % 10 !== 9) {
          h.writer.answers.set(m.supplier_code, [
            { ok: false, code: 'WRITE_FAILED' },
          ]);
        }
      });
      const result = await h.executor.execute(h.run());
      expect(result.status).toBe('SUCCEEDED');
      expect(applyBlock(result.report).models).toMatchObject({
        CREATE: 3,
        ERROR: 27,
      });
    });

    it('retries the collections stage once after a lock timeout, then fails', async () => {
      const h = harness(1);
      h.collections.errors = [new ApplyLockTimeoutError()];
      const ok = await h.executor.execute(h.run());
      expect(ok.status).toBe('SUCCEEDED');
      expect(h.collections.applied).toBe(1);

      const bad = harness(1);
      bad.collections.errors = [
        new ApplyLockTimeoutError(),
        new ApplyLockTimeoutError(),
      ];
      const result = await bad.executor.execute(bad.run());
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^WRITE_LOCK_TIMEOUT:/);
      expect(bad.writer.executed).toHaveLength(0);
    });
  });

  describe('resume, cancel, shutdown, lost run (design 5.5)', () => {
    it('resumes at the stored batch and counts like an uninterrupted run', async () => {
      const h = harness(60);
      let batches = 0;
      h.tuning.afterBatch = () => {
        batches += 1;
        if (batches === 1) h.abort.abort('shutdown');
      };
      const first = h.executor.execute(h.run());
      await expect(first).rejects.toMatchObject({
        code: 'SUPPLIER_CANCELLED',
        shutdown: true,
      });
      expect(h.writer.executed).toHaveLength(APPLY_BATCH_MODELS);
      const stored = h.store.stored();
      expect(stored.cursor).toEqual({
        stage: 'products',
        batch_i: 1,
        total: 60,
      });

      const again = harness(0);
      again.store.models = h.store.models;
      again.store.outcomes = h.store.outcomes;
      again.shop.products = h.shop.products;
      const result = await again.executor.execute(
        again.run({ cursor: stored.cursor, stats: stored.stats }),
      );
      expect(result.status).toBe('SUCCEEDED');
      // Only the two batches that were left; nothing is written twice.
      expect(again.writer.executed).toHaveLength(35);
      expect(again.store.batchReads[0]).toEqual({ skip: 25, take: 25 });
      // The collections stage runs again (it gives the collection ids).
      expect(again.collections.applied).toBe(1);
      const block = applyBlock(result.report);
      expect(block.models.CREATE).toBe(60);
      expect(block.variants.create).toBe(120);
      expect(block.tx_ms.n).toBe(60);
    });

    it('a batch that was cut short is planned again: written models are unchanged', async () => {
      const h = harness(30);
      // The shutdown arrives after the third model of the first batch.
      h.tuning.afterModel = (code) => {
        if (code === 'M002') h.abort.abort('shutdown');
      };
      await expect(h.executor.execute(h.run())).rejects.toBeInstanceOf(
        SupplierError,
      );
      expect(h.writer.executed).toHaveLength(3);
      const stored = h.store.stored();
      expect(stored.cursor).toEqual({
        stage: 'products',
        batch_i: 0,
        total: 30,
      });
      // What was written so far is kept in the counters.
      expect(stored.stats?.apply?.variants.create).toBe(6);

      const again = harness(0);
      again.store.models = h.store.models;
      again.store.outcomes = h.store.outcomes;
      again.shop.products = h.shop.products;
      const result = await again.executor.execute(
        again.run({ cursor: stored.cursor, stats: stored.stats }),
      );
      expect(again.writer.executed).toHaveLength(27);
      const block = applyBlock(result.report);
      // CREATE stays CREATE for the three models of the first attempt.
      expect(block.models).toMatchObject({ CREATE: 30, UNCHANGED: 0 });
      expect(block.variants.create).toBe(60);
    });

    it('a process that dies inside a batch loses no counter of a written model', async () => {
      const h = harness(30);
      // Nothing is stored after this point, as when the process is killed.
      h.tuning.afterModel = (code) => {
        if (code === 'M002') throw new RunLostError();
      };
      await expect(h.executor.execute(h.run())).rejects.toBeInstanceOf(
        RunLostError,
      );
      const stored = h.store.stored();
      expect(stored.cursor).toMatchObject({ stage: 'products', batch_i: 0 });
      expect(stored.stats?.apply?.variants.create).toBe(6);

      const again = harness(0);
      again.store.models = h.store.models;
      again.store.outcomes = h.store.outcomes;
      again.shop.products = h.shop.products;
      const result = await again.executor.execute(
        again.run({ cursor: stored.cursor, stats: stored.stats }),
      );
      expect(result.status).toBe('SUCCEEDED');
      expect(again.writer.executed).toHaveLength(27);
      expect(applyBlock(result.report).variants.create).toBe(60);
    });

    it('a resumed attempt stores its own counters, so a second resume loses none', async () => {
      const h = harness(60);
      // Attempt 1 dies right after its first batch was committed.
      h.tuning.afterBatch = () => {
        throw new RunLostError();
      };
      await expect(h.executor.execute(h.run())).rejects.toBeInstanceOf(
        RunLostError,
      );
      const first = h.store.stored();
      expect(first.cursor).toMatchObject({ stage: 'products', batch_i: 1 });
      expect(first.stats?.apply?.variants.create).toBe(50);

      // Attempt 2 resumes and dies inside the second batch, after two models.
      const second = harness(0);
      second.store.models = h.store.models;
      second.store.outcomes = h.store.outcomes;
      second.shop.products = h.shop.products;
      second.tuning.afterModel = (code) => {
        if (code === 'M026') throw new RunLostError();
      };
      await expect(
        second.executor.execute(
          second.run({ cursor: first.cursor, stats: first.stats }),
        ),
      ).rejects.toBeInstanceOf(RunLostError);
      expect(second.writer.executed).toHaveLength(2);
      const stored = second.store.stored();
      // The resume point did not move (no cursor was stored by this
      // attempt), the counters of the two models are stored.
      expect(stored.cursor).toBeNull();
      expect(stored.stats?.apply?.variants.create).toBe(54);
      expect(stored.stats?.apply?.links.added).toBe(27);
      expect(stored.stats?.apply?.tx.n).toBe(27);

      // Attempt 3 runs to the end: the report counts all three attempts.
      const third = harness(0);
      third.store.models = h.store.models;
      third.store.outcomes = h.store.outcomes;
      third.shop.products = h.shop.products;
      const result = await third.executor.execute(
        third.run({ cursor: first.cursor, stats: stored.stats }),
      );
      expect(result.status).toBe('SUCCEEDED');
      expect(third.writer.executed).toHaveLength(33);
      const block = applyBlock(result.report);
      expect(block.models.CREATE).toBe(60);
      expect(block.variants.create).toBe(120);
      expect(block.links.added).toBe(60);
      expect(block.tx_ms.n).toBe(60);
      // The stats handed to the runner are the ones the report was built from.
      expect(
        (result.stats as { apply?: ApplyRunState }).apply?.variants.create,
      ).toBe(120);
    });

    it('a resumed attempt stores the mark of a public write before the batch', async () => {
      const h = harness(30);
      h.tuning.afterBatch = () => {
        throw new RunLostError();
      };
      await expect(h.executor.execute(h.run())).rejects.toBeInstanceOf(
        RunLostError,
      );
      const stored = h.store.stored();

      // The owner published the five models that are left.
      const again = harness(0);
      again.store.models = h.store.models;
      again.store.outcomes = h.store.outcomes;
      again.shop.products = h.shop.products;
      for (const model of h.store.models.slice(APPLY_BATCH_MODELS)) {
        const code = model.supplier_code;
        model.product_id = `p-${code}`;
        again.shop.products.set(
          code,
          shopProduct(code, { status: 'PUBLISHED' }),
        );
      }
      again.planner.script = (input) =>
        basePlan(input.model.supplier_code, {
          action: 'UPDATE',
          write: true,
          product_id: input.shop?.id ?? null,
        });
      const seen: boolean[] = [];
      again.tuning.afterModel = () => {
        const last = again.store.commits[again.store.commits.length - 1];
        seen.push(last.stats.apply?.public_pending === true);
      };
      const result = await again.executor.execute(
        again.run({ cursor: stored.cursor, stats: stored.stats }),
      );
      expect(result.status).toBe('SUCCEEDED');
      expect(seen).toEqual([true, true, true, true, true]);
      expect(again.revalidation.calls).toHaveLength(1);
    });

    it('ends CANCELLED on a cancel request, between two models', async () => {
      const h = harness(30);
      h.tuning.afterModel = (code) => {
        if (code === 'M004') h.store.check = 'cancelled';
      };
      const result = await h.executor.execute(h.run());
      expect(result.status).toBe('CANCELLED');
      expect(h.writer.executed).toHaveLength(5);
      expect(applyBlock(result.report).models.CREATE).toBe(5);
    });

    it('stops at once when the run is no longer ours', async () => {
      const h = harness(30);
      h.tuning.afterModel = (code) => {
        if (code === 'M001') h.store.check = 'lost';
      };
      await expect(h.executor.execute(h.run())).rejects.toBeInstanceOf(
        RunLostError,
      );
      expect(h.writer.executed).toHaveLength(2);
      expect(h.revalidation.calls).toEqual([]);
    });

    it('turns the lost claim a writer found into a lost run', async () => {
      const h = harness(3);
      h.writer.answers.set('M001', [new ApplyRunLostError()]);
      await expect(h.executor.execute(h.run())).rejects.toBeInstanceOf(
        RunLostError,
      );
      expect(h.writer.executed).toHaveLength(2);
    });

    it('fails with the class name only on an unexpected error', async () => {
      const h = harness(2);
      h.writer.answers.set('M001', [new TypeError('row data: secret title')]);
      const result = await h.executor.execute(h.run());
      expect(result.status).toBe('FAILED');
      expect(result.error).toBe('INTERNAL_ERROR: TypeError');
      expect(allStrings(result).join('\n')).not.toContain('secret title');
    });
  });

  describe('listing index (design 10)', () => {
    const published = (h: ReturnType<typeof harness>, codes: string[]) => {
      for (const code of codes) {
        const model = h.store.models.find((m) => m.supplier_code === code);
        if (model) model.product_id = `p-${code}`;
        h.shop.products.set(code, shopProduct(code, { status: 'PUBLISHED' }));
      }
      h.planner.script = (input) =>
        input.shop === null
          ? createPlan(input.model.supplier_code)
          : basePlan(input.model.supplier_code, {
              action: 'UPDATE',
              write: true,
              product_id: input.shop.id,
            });
    };

    it('re-indexes the listed products of a batch and refreshes ranks once', async () => {
      const h = harness(30);
      published(h, ['M001', 'M002', 'M027']);
      const result = await h.executor.execute(h.run());
      expect(h.listing.rebuilt).toEqual([['p-M001', 'p-M002'], ['p-M027']]);
      expect(h.listing.calls).toEqual(['products', 'products', 'ranks']);
      expect(applyBlock(result.report).index).toEqual({
        rebuild_calls: 2,
        rank_refreshes: 1,
        store_rebuilds: 0,
      });
    });

    it('rebuilds the store when its index was never built and it has a published product', async () => {
      const h = harness(2);
      h.store.listing = null;
      h.store.publishedSynced = true;
      await h.executor.execute(h.run());
      expect(h.listing.calls).toEqual(['store']);

      const none = harness(2);
      none.store.listing = null;
      await none.executor.execute(none.run());
      expect(none.listing.calls).toEqual([]);
    });

    it('heals a failed batch with a store rebuild at the end', async () => {
      const h = harness(2);
      published(h, ['M000']);
      h.listing.failBatch = true;
      const result = await h.executor.execute(h.run());
      expect(result.status).toBe('SUCCEEDED');
      expect(h.listing.calls).toEqual(['store']);
    });
  });

  describe('storefront cache: one revalidation per run (R6)', () => {
    const withPublished = (h: ReturnType<typeof harness>) => {
      for (const model of h.store.models) {
        const code = model.supplier_code;
        model.product_id = `p-${code}`;
        h.shop.products.set(code, shopProduct(code, { status: 'PUBLISHED' }));
      }
      h.planner.script = (input) =>
        basePlan(input.model.supplier_code, {
          action: 'UPDATE',
          write: true,
          product_id: input.shop?.id ?? null,
        });
    };

    it('sends exactly one for a run that wrote published products in many batches', async () => {
      const h = harness(60);
      withPublished(h);
      const result = await h.executor.execute(h.run());
      expect(h.revalidation.calls).toEqual(['store-1']);
      expect(applyBlock(result.report).revalidations).toBe(1);
    });

    it('sends one when a collection the storefront shows was created', async () => {
      const h = harness(1);
      h.collections.result = {
        ...h.collections.result,
        created: 3,
        public_changed: true,
      };
      const result = await h.executor.execute(h.run());
      expect(h.revalidation.calls).toHaveLength(1);
      expect(applyBlock(result.report).collections.created).toBe(3);
    });

    it('sends one when the run is cancelled or fails after a public write', async () => {
      const cancelled = harness(30);
      withPublished(cancelled);
      cancelled.tuning.afterModel = (code) => {
        if (code === 'M002') cancelled.store.check = 'cancelled';
      };
      expect((await cancelled.executor.execute(cancelled.run())).status).toBe(
        'CANCELLED',
      );
      expect(cancelled.revalidation.calls).toHaveLength(1);

      const failed = harness(30);
      withPublished(failed);
      failed.writer.answers.set('M003', [new TypeError('x')]);
      expect((await failed.executor.execute(failed.run())).status).toBe(
        'FAILED',
      );
      expect(failed.revalidation.calls).toHaveLength(1);
    });

    it('sends none when the run is handed back, and one at the end of the resumed run', async () => {
      const h = harness(30);
      withPublished(h);
      h.tuning.afterBatch = () => h.abort.abort('shutdown');
      await expect(h.executor.execute(h.run())).rejects.toBeInstanceOf(
        SupplierError,
      );
      expect(h.revalidation.calls).toEqual([]);
      const stored = h.store.stored();
      expect(stored.stats?.apply?.public_changed).toBe(true);

      const again = harness(0);
      again.store.models = h.store.models;
      again.shop.products = h.shop.products;
      // Everything left is unchanged in the second attempt.
      const result = await again.executor.execute(
        again.run({ cursor: stored.cursor, stats: stored.stats }),
      );
      expect(result.status).toBe('SUCCEEDED');
      expect(again.revalidation.calls).toEqual(['store-1']);
    });

    it('marks the run before a batch writes public data, so a crash inside it is not forgotten', async () => {
      const h = harness(2);
      withPublished(h);
      const seen: boolean[] = [];
      h.tuning.afterModel = () => {
        const last = h.store.commits[h.store.commits.length - 1];
        seen.push(last.stats.apply?.public_pending === true);
      };
      await h.executor.execute(h.run());
      expect(seen).toEqual([true, true]);
      // A later attempt that finds the mark assumes a public write.
      const crashed = h.store.commits.find(
        (c) => c.stats.apply?.public_pending === true,
      );
      const again = harness(0);
      again.store.models = h.store.models;
      again.shop.products = h.shop.products;
      again.planner.script = (input) => basePlan(input.model.supplier_code);
      await again.executor.execute(
        again.run({
          cursor: { stage: 'products', batch_i: 0, total: 2 },
          stats: crashed?.stats,
        }),
      );
      expect(again.writer.executed).toHaveLength(0);
      expect(again.revalidation.calls).toHaveLength(1);
    });
  });

  describe('findings of the phase 2 review', () => {
    it('stops before the next batch when the app is switched off during the run', async () => {
      const h = harness(60);
      h.tuning.afterBatch = (i) => {
        if (i === 0) h.gate.value = 'app_off';
      };
      const result = await h.executor.execute(h.run());
      expect(result.status).toBe('FAILED');
      expect(result.error).toMatch(/^SUPPLIER_APP_OFF: /);
      // The first batch only: nothing of the second or third was written.
      expect(h.writer.executed).toHaveLength(APPLY_BATCH_MODELS);
      expect(h.store.issues().map((i) => i.code)).toContain('GUARD_APP_OFF');
      // The resume point stays on the batch that was not written.
      expect(h.store.stored().cursor).toEqual({
        stage: 'products',
        batch_i: 1,
        total: 60,
      });
    });

    it('marks the run before a restore puts a published status back', async () => {
      const h = harness(1);
      const model = h.store.models[0];
      model.product_id = 'p-M000';
      h.shop.products.set('M000', shopProduct('M000', { status: 'ARCHIVED' }));
      h.planner.script = (input) =>
        basePlan(input.model.supplier_code, {
          action: 'RESTORE',
          write: true,
          product_id: input.shop?.id ?? null,
          product: { set: { status: 'PUBLISHED' } },
        });
      const seen: boolean[] = [];
      h.tuning.afterModel = () => {
        const last = h.store.commits[h.store.commits.length - 1];
        seen.push(last.stats.apply?.public_pending === true);
      };
      await h.executor.execute(h.run());
      // Stored before the write: a crash inside the batch is not forgotten
      // (whether public data really changed is the writer's answer).
      expect(seen).toEqual([true]);
    });

    it('stores an unmapped gender code once per run, not once per model', async () => {
      const h = harness(30);
      h.planner.script = (input) => ({
        ...createPlan(input.model.supplier_code),
        issues: [
          {
            level: 'WARN',
            code: 'GENDER_UNMAPPED',
            ref: input.model.supplier_code,
            field: input.model.supplier_code < 'M020' ? 'gender:7' : 'gender:9',
            message: 'The gender code of the model has no audience.',
          },
        ],
      });
      await h.executor.execute(h.run());
      expect(
        h.store
          .issues()
          .filter((i) => i.code === 'GENDER_UNMAPPED')
          .map((i) => `${i.field}:${i.ref}`),
      ).toEqual(['gender:7:M000', 'gender:9:M020']);
    });

    it('trusts the absence of a row only after a read that finished its sweep (R1)', async () => {
      const trusted = async (read: Parameters<typeof goodRead>[0]) => {
        const h = harness(1);
        h.store.reads.set(READ_ID, goodRead(read));
        h.store.previous = goodRead({});
        await h.executor.execute(h.run());
        return h.planner.settings().absence_trusted;
      };
      expect(await trusted({})).toBe(true);
      // The first whole read after a brand or outlet change.
      expect(await trusted({ sweep: 'settings_changed' })).toBe(false);
    });

    it('gives ended runs their missing storefront flush, once per store', async () => {
      const h = harness(0);
      h.store.ended = [
        { id: 'run-a', store_id: 'store-1' },
        { id: 'run-b', store_id: 'store-1' },
        { id: 'run-c', store_id: 'store-2' },
      ];
      expect(await h.executor.flushEndedRuns()).toBe(2);
      expect(h.revalidation.calls).toEqual(['store-1', 'store-2']);
      expect(h.store.cleared).toEqual(['run-a', 'run-b', 'run-c']);
      // Nothing is owed any more.
      expect(await h.executor.flushEndedRuns()).toBe(0);
      expect(h.revalidation.calls).toHaveLength(2);
    });

    it('keeps the mark of an ended run whose late flush failed', async () => {
      const h = harness(0);
      h.store.ended = [{ id: 'run-a', store_id: 'store-1' }];
      h.revalidation.storeChanged = () => Promise.reject(new TypeError('x'));
      expect(await h.executor.flushEndedRuns()).toBe(0);
      expect(h.store.cleared).toEqual([]);
      expect(h.store.ended).toHaveLength(1);
    });
  });

  describe('issues and report (design 11, R14)', () => {
    it('stores plan and writer issues, and the plan issues once', async () => {
      const h = harness(2);
      h.planner.script = (input) => ({
        ...createPlan(input.model.supplier_code),
        issues: [
          {
            level: 'INFO',
            code: 'OPTION_MISSING',
            ref: input.model.supplier_code,
            message: 'The model has no size option.',
          },
        ],
      });
      h.writer.answers.set('M000', [
        {
          issues: [
            {
              level: 'INFO',
              code: 'SLUG_COLLISION',
              ref: 'M000',
              message: 'The slug was taken; a suffix was added.',
            },
          ],
        },
      ]);
      await h.executor.execute(h.run());
      // The plan stage counts only: its issues are stored by the products stage.
      expect(
        h.store
          .issues()
          .map((i) => `${i.code}:${i.ref}`)
          .sort(),
      ).toEqual([
        'OPTION_MISSING:M000',
        'OPTION_MISSING:M001',
        'SLUG_COLLISION:M000',
      ]);
    });

    it('holds no amount and none of the dry run report', async () => {
      const h = harness(3);
      for (const m of h.store.models) m.last_seen_run_id = RUN_ID;
      const result = await h.executor.execute(
        h.run({ options: { source: 'fetch' } }),
      );
      const text = allStrings(result.report).join('\n');
      expect(text).not.toMatch(/cost|amount|price_detail/i);
      expect(Object.keys(result.report ?? {}).sort()).toEqual([
        'apply',
        'brand',
        'connector',
        'environment',
        'failed_code',
        'fetch',
        'mode',
        'shapes_source',
        'source',
        'v',
      ]);
      expect(result.reportBytes).toBe(
        Buffer.byteLength(JSON.stringify(result.report)),
      );
    });

    it('keeps the state of stage B in the stats of the run', async () => {
      const h = harness(2);
      const result = await h.executor.execute(h.run());
      const state = (result.stats as { apply?: ApplyRunState }).apply;
      expect(state).toMatchObject({
        v: 1,
        ledger_run_id: READ_ID,
        public_changed: false,
        public_pending: false,
        failure_streak: 0,
      });
      expect(state?.guards.every((g) => !g.blocking)).toBe(true);
    });
  });

  describe('preview of a dry run', () => {
    const dry = (h: ReturnType<typeof harness>, over = {}) => {
      for (const m of h.store.models) m.last_seen_run_id = 'run-dry';
      return h.run({
        id: 'run-dry',
        mode: 'DRY_RUN',
        options: { source: 'fetch' },
        queued: { ledger_run_id: null, dry_run_id: null },
        ...over,
      });
    };

    it('plans with the same planner and calls no writer', async () => {
      const h = harness(30);
      h.store.previous = goodRead();
      const block = await h.executor.preview(dry(h), h.dryRun.stats);
      expect(block).toMatchObject({
        v: 1,
        ledger_run_id: 'run-dry',
        text_lang: 'en-GB',
        blocking: false,
      });
      expect(block?.counts.models.CREATE).toBe(30);
      expect(block?.counts.variants.create).toBe(60);
      expect(block?.samples).toHaveLength(20);
      expect(block?.guards.map((g) => g.code).sort()).toEqual([
        'GUARD_APP_OFF',
        'GUARD_DEACTIVATION_SHARE',
        'GUARD_EMPTY_LEDGER',
        'GUARD_ENV_DEVELOPMENT',
        'GUARD_LEDGER_UNQUALIFIED',
        'GUARD_SHORT_LIST',
        'GUARD_STORE_UNREADABLE',
      ]);
      expect(h.writer.executed).toHaveLength(0);
      expect(h.writer.marked).toHaveLength(0);
      expect(h.collections.applied).toBe(0);
      expect(h.store.commits).toHaveLength(0);
      expect(h.revalidation.calls).toEqual([]);
    });

    it('shows the plan of a test-system read and blocks an apply on it', async () => {
      const h = harness(3);
      h.dryRun.stats.read = {
        environment: 'development',
        brand: 'roly',
        outlet: 'exclude',
      };
      const block = await h.executor.preview(
        dry(h, { queued: { environment: 'development', ledger_run_id: null } }),
        h.dryRun.stats,
      );
      expect(block?.blocking).toBe(true);
      expect(block?.counts.models.CREATE).toBe(3);
      expect(block?.guards.find((g) => g.blocking)?.code).toBe(
        'GUARD_ENV_DEVELOPMENT',
      );
    });

    it('blocks on a read with a model limit', async () => {
      const h = harness(3);
      h.dryRun.stats.missing_sweep = 'model_limit';
      const block = await h.executor.preview(
        dry(h, {
          options: { source: 'fetch', model_limit: 3 },
          queued: { ledger_run_id: null },
        }),
        h.dryRun.stats,
      );
      expect(
        block?.guards.filter((g) => g.blocking).map((g) => g.code),
      ).toEqual(['GUARD_LEDGER_UNQUALIFIED']);
    });

    it('is planned without a platform category, and blocks', async () => {
      const h = harness(2);
      const block = await h.executor.preview(
        dry(h, { queued: { platform_category_id: null, ledger_run_id: null } }),
        h.dryRun.stats,
      );
      expect(block?.counts.models.CREATE).toBe(2);
      expect(
        block?.guards.filter((g) => g.blocking).map((g) => g.code),
      ).toEqual(['GUARD_STORE_UNREADABLE']);
    });

    it('answers nothing for a run that records no queued settings', async () => {
      const h = harness(1);
      const input = dry(h);
      input.run.options = { outlet: 'exclude' };
      expect(await h.executor.preview(input, h.dryRun.stats)).toBeNull();
    });

    it('passes a cancel and a shutdown on as the dry run does', async () => {
      const h = harness(3);
      h.store.check = 'cancelled';
      await expect(
        h.executor.preview(dry(h), h.dryRun.stats),
      ).rejects.toMatchObject({ code: 'SUPPLIER_CANCELLED', shutdown: false });
      const stopped = harness(3);
      stopped.abort.abort('shutdown');
      await expect(
        stopped.executor.preview(dry(stopped), stopped.dryRun.stats),
      ).rejects.toMatchObject({ code: 'SUPPLIER_CANCELLED', shutdown: true });
    });
  });
});
