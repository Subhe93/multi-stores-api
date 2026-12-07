import { IDS, setApp } from './ab-fake-db.mockspec';
import {
  ADMIN,
  CSS,
  DAY_MS,
  META,
  OWNER_A,
  buildAb,
  codeOf,
  errorOf,
} from './ab-harness.mockspec';

jest.mock('../storefront/storefront.service', () => ({
  resolveProductTargetBySlug: jest.fn(),
}));

const UNKNOWN_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

describe('AbExperimentsService: create', () => {
  it('creates a DRAFT with defaults, private tokens and the code checks applied', async () => {
    const h = buildAb();
    const exp = await h.createDraft({ notes: '  first try  ' });
    expect(exp).toMatchObject({
      store_id: IDS.storeA,
      store_name: 'Alpha Store',
      store_slug: 'alpha',
      store_public_host: 'alpha.example.com',
      name: 'Buy button colour',
      status: 'DRAFT',
      split_b: 50,
      goal: 'add_to_cart',
      notes: 'first try',
      css: CSS,
      js: '',
      css_bytes: CSS.length,
      js_bytes: 0,
      targets: ['[data-section-key="product-buy"]'],
      code_warnings: [],
      products_count: 1,
      days_running: 0,
      visitors: { A: 0, B: 0 },
      started_at: null,
      ended_by_role: null,
      app: { available: true, enabled: true },
      settings: { require_consent: false },
    });
    expect(exp.preview_token).toMatch(/^[0-9a-f]{64}$/);
    // Primary locale of the store (sv) names the product.
    expect(exp.products).toEqual([
      {
        kind: 'product',
        id: IDS.mug,
        title: 'Titel mug',
        slug: 'mug-sv',
        image_url: '/uploads/mug.jpg',
        status: 'PUBLISHED',
      },
    ]);
    const row = h.db.abExperiment[0];
    expect(row.visitor_salt).toMatch(/^[0-9a-f]{64}$/);
    expect(row.visitor_salt).not.toBe(row.preview_token);
    expect(row.created_by).toBe(ADMIN.id);
    // The salt never leaves the service.
    expect(JSON.stringify(exp)).not.toContain(row.visitor_salt);
  });

  it('needs the app to be AVAILABLE for the store (enabled is not needed)', async () => {
    const h = buildAb();
    expect(await codeOf(h.createDraft({ store_id: IDS.storeB }))).toBe(
      'STORE_APP_NOT_AVAILABLE',
    );
    setApp(h.db, IDS.storeB, { available: true, enabled: false });
    const exp = await h.createDraft({
      store_id: IDS.storeB,
      products: [{ kind: 'custom_product', id: IDS.customTee }],
    });
    expect(exp.app).toEqual({ available: true, enabled: false });
    expect(exp.products[0]).toMatchObject({
      kind: 'custom_product',
      id: IDS.customTee,
      title: 'Custom tee',
    });
  });

  it('answers friendly codes for every form mistake', async () => {
    const h = buildAb();
    expect(await codeOf(h.createDraft({ store_id: UNKNOWN_ID }))).toBe(
      'STORE_NOT_FOUND',
    );
    expect(await codeOf(h.createDraft({ name: '   ' }))).toBe(
      'AB_NAME_INVALID',
    );
    expect(await codeOf(h.createDraft({ name: 'x'.repeat(121) }))).toBe(
      'AB_NAME_INVALID',
    );
    expect(await codeOf(h.createDraft({ notes: 'n'.repeat(1001) }))).toBe(
      'AB_NOTES_TOO_LONG',
    );
    for (const split of [0, 100, -1, 12.5]) {
      expect(await codeOf(h.createDraft({ split_b: split }))).toBe(
        'AB_SPLIT_INVALID',
      );
    }
    expect(
      await errorOf(h.createDraft({ css: 'é'.repeat(10001) })),
    ).toMatchObject({ http: 400, code: 'AB_CODE_TOO_LARGE', field: 'css' });
    expect(
      await errorOf(h.createDraft({ js: 'x'.repeat(20001) })),
    ).toMatchObject({ code: 'AB_CODE_TOO_LARGE', field: 'js' });
    expect(await codeOf(h.createDraft({ css: '@import url(x)' }))).toBe(
      'AB_CSS_FORBIDDEN',
    );
    expect(await codeOf(h.createDraft({ js: 'x="</script>"' }))).toBe(
      'AB_JS_FORBIDDEN',
    );
    expect(h.db.abExperiment).toHaveLength(0);
  });

  it('refuses products of another store, unknown products, duplicates and too many', async () => {
    const h = buildAb();
    expect(
      await errorOf(
        h.createDraft({
          products: [{ kind: 'product', id: IDS.otherStoreProduct }],
        }),
      ),
    ).toMatchObject({
      http: 400,
      code: 'AB_PRODUCT_INVALID',
      product_id: IDS.otherStoreProduct,
    });
    // A custom product of another creator.
    expect(
      await codeOf(
        h.createDraft({
          products: [{ kind: 'custom_product', id: IDS.customTee }],
        }),
      ),
    ).toBe('AB_PRODUCT_INVALID');
    // The right id under the wrong kind.
    expect(
      await codeOf(
        h.createDraft({ products: [{ kind: 'custom_product', id: IDS.mug }] }),
      ),
    ).toBe('AB_PRODUCT_INVALID');
    expect(
      await codeOf(
        h.createDraft({
          products: [
            { kind: 'product', id: IDS.mug },
            { kind: 'product', id: IDS.mug },
          ],
        }),
      ),
    ).toBe('AB_PRODUCT_INVALID');
    const many = Array.from({ length: 51 }, (_, i) => ({
      kind: 'product' as const,
      id: `c0000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`,
    }));
    expect(await codeOf(h.createDraft({ products: many }))).toBe(
      'AB_TOO_MANY_PRODUCTS',
    );
    expect(h.db.abExperiment).toHaveLength(0);
  });

  it('records the creation and the code save in the audit log (hashes and sizes, never the code)', async () => {
    const h = buildAb();
    const exp = await h.createDraft({ js: "ab.setText('h1','Hi')" });
    expect(h.actions()).toEqual([
      'ab_experiment.created',
      'ab_experiment.code_saved',
    ]);
    const saved = h.audit.record.mock.calls[1][0];
    expect(saved).toMatchObject({
      actor: ADMIN,
      targetType: 'store',
      targetId: IDS.storeA,
      targetLabel: `Buy button colour (${exp.id})`,
      meta: META,
    });
    const fields = saved.fields as string[];
    expect(fields.slice(0, 2)).toEqual(['css', 'js']);
    expect(fields).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^css_sha256:[0-9a-f]{12}$/),
        `css_bytes:${CSS.length}`,
        expect.stringMatching(/^js_sha256:[0-9a-f]{12}$/),
        'js_bytes:21',
      ]),
    );
    expect(JSON.stringify(h.audit.record.mock.calls)).not.toContain('E11D48');

    // A draft without code records no code save.
    h.audit.record.mockClear();
    await h.createDraft({ css: '', name: 'Empty' });
    expect(h.actions()).toEqual(['ab_experiment.created']);
  });
});

describe('AbExperimentsService: transitions', () => {
  const actionsOf = ['start', 'pause', 'resume', 'end'] as const;
  type Action = (typeof actionsOf)[number];
  type Status = 'DRAFT' | 'RUNNING' | 'PAUSED' | 'ENDED';

  async function inStatus(status: Status) {
    const h = buildAb();
    const draft = await h.createDraft();
    if (status !== 'DRAFT') await h.experiments.start(ADMIN, draft.id, META);
    if (status === 'PAUSED') await h.experiments.pause(ADMIN, draft.id, META);
    if (status === 'ENDED') await h.experiments.end(ADMIN, draft.id, META);
    h.audit.record.mockClear();
    h.revalidation.revalidateStoreById.mockClear();
    return { h, id: draft.id };
  }

  const allowed: Record<Status, Action[]> = {
    DRAFT: ['start'],
    RUNNING: ['pause', 'end'],
    PAUSED: ['resume', 'end'],
    ENDED: [],
  };
  const after: Record<Action, Status> = {
    start: 'RUNNING',
    pause: 'PAUSED',
    resume: 'RUNNING',
    end: 'ENDED',
  };
  const audited: Record<Action, string> = {
    start: 'ab_experiment.started',
    pause: 'ab_experiment.paused',
    resume: 'ab_experiment.resumed',
    end: 'ab_experiment.ended',
  };

  for (const status of ['DRAFT', 'RUNNING', 'PAUSED', 'ENDED'] as const) {
    for (const action of actionsOf) {
      const ok = allowed[status].includes(action);
      it(`${action} from ${status}: ${ok ? 'allowed' : '409 AB_INVALID_TRANSITION'}`, async () => {
        const { h, id } = await inStatus(status);
        const call = h.experiments[action](ADMIN, id, META);
        if (!ok) {
          expect(await errorOf(call)).toMatchObject({
            http: 409,
            code: 'AB_INVALID_TRANSITION',
            from: status,
            action,
          });
          expect(h.db.abExperiment[0].status).toBe(status);
          expect(h.revalidation.revalidateStoreById).not.toHaveBeenCalled();
          expect(h.actions()).toEqual([]);
          return;
        }
        const exp = await call;
        expect(exp.status).toBe(after[action]);
        // The storefront answer changed: the store is revalidated, and the
        // step is in the audit log.
        expect(h.revalidation.revalidateStoreById).toHaveBeenCalledWith(
          IDS.storeA,
        );
        expect(h.actions()).toEqual([audited[action]]);
      });
    }
  }

  it('start sets started_at and takes the product slot; end frees it and names who ended', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    expect(running.started_at).toEqual(h.clock.now);
    expect(h.db.abExperimentProduct.every((p) => p.active)).toBe(true);

    h.clock.now = new Date(h.clock.now.getTime() + 3 * DAY_MS + 1000);
    const paused = await h.experiments.pause(ADMIN, running.id, META);
    expect(paused.paused_at).toEqual(h.clock.now);
    // A paused experiment keeps its slot so it can always resume.
    expect(h.db.abExperimentProduct.every((p) => p.active)).toBe(true);
    expect(paused.days_running).toBe(3);

    const ended = await h.experiments.end(ADMIN, running.id, META);
    expect(ended).toMatchObject({ status: 'ENDED', ended_by_role: 'ADMIN' });
    expect(ended.ended_at).toEqual(h.clock.now);
    expect(h.db.abExperimentProduct.every((p) => !p.active)).toBe(true);
    expect(h.db.abExperiment[0].ended_by).toBe(ADMIN.id);

    // The clock stops at the end.
    h.clock.now = new Date(h.clock.now.getTime() + 10 * DAY_MS);
    expect((await h.experiments.adminGet(running.id)).days_running).toBe(3);
  });

  it('start needs a product, some code and the app available AND enabled', async () => {
    const h = buildAb();
    const noProducts = await h.createDraft({ products: [] });
    expect(await codeOf(h.experiments.start(ADMIN, noProducts.id))).toBe(
      'AB_NO_PRODUCTS',
    );
    const noCode = await h.createDraft({ css: '  ', js: '' });
    expect(await codeOf(h.experiments.start(ADMIN, noCode.id))).toBe(
      'AB_NO_CODE',
    );
    const ready = await h.createDraft();
    setApp(h.db, IDS.storeA, { enabled: false });
    expect(await errorOf(h.experiments.start(ADMIN, ready.id))).toMatchObject({
      http: 409,
      code: 'AB_APP_NOT_ENABLED',
    });
    setApp(h.db, IDS.storeA, { available: false, enabled: true });
    expect(await codeOf(h.experiments.start(ADMIN, ready.id))).toBe(
      'AB_APP_NOT_ENABLED',
    );
    expect(h.db.abExperiment.every((e) => e.status === 'DRAFT')).toBe(true);
  });

  it('resume needs the app in effect', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    await h.experiments.pause(ADMIN, running.id);
    setApp(h.db, IDS.storeA, { enabled: false });
    expect(await codeOf(h.experiments.resume(ADMIN, running.id))).toBe(
      'AB_APP_NOT_ENABLED',
    );
    expect(h.db.abExperiment[0].status).toBe('PAUSED');
  });

  it('one RUNNING / PAUSED experiment per product: 409 AB_PRODUCT_BUSY names the other one', async () => {
    const h = buildAb();
    const first = await h.createRunning({ name: 'First' });
    const second = await h.createDraft({ name: 'Second' });
    expect(await errorOf(h.experiments.start(ADMIN, second.id))).toMatchObject({
      http: 409,
      code: 'AB_PRODUCT_BUSY',
      product_id: IDS.mug,
      experiment_id: first.id,
      experiment_name: 'First',
    });
    // Still busy while the first one is only paused.
    await h.experiments.pause(ADMIN, first.id);
    expect(await codeOf(h.experiments.start(ADMIN, second.id))).toBe(
      'AB_PRODUCT_BUSY',
    );
    // Free once it has ended.
    await h.experiments.end(ADMIN, first.id);
    expect((await h.experiments.start(ADMIN, second.id)).status).toBe(
      'RUNNING',
    );
  });

  it('the unique index decides a race the pre-check missed: mapped to AB_PRODUCT_BUSY, nothing half-started', async () => {
    const h = buildAb();
    const first = await h.createRunning({ name: 'First' });
    const second = await h.createDraft({ name: 'Second' });
    // The pre-check sees no busy row (as if the first one started just
    // after it): only the index stops the second start.
    const findFirst = h.prisma.abExperimentProduct.findFirst;
    let calls = 0;
    h.prisma.abExperimentProduct.findFirst = ((args: never) => {
      calls += 1;
      return calls === 1 ? Promise.resolve(null) : findFirst(args);
    }) as typeof findFirst;
    expect(await errorOf(h.experiments.start(ADMIN, second.id))).toMatchObject({
      http: 409,
      code: 'AB_PRODUCT_BUSY',
      experiment_id: first.id,
    });
    // Rolled back: still a draft without a slot.
    const row = h.db.abExperiment.find((e) => e.id === second.id);
    expect(row?.status).toBe('DRAFT');
    expect(row?.started_at).toBeNull();
    expect(
      h.db.abExperimentProduct
        .filter((p) => p.experiment_id === second.id)
        .every((p) => !p.active),
    ).toBe(true);
  });

  it('a transition drops the beacon cache entry of the experiment', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    h.cache.set(running.id, null, Date.now());
    await h.experiments.pause(ADMIN, running.id);
    expect(h.cache.get(running.id, Date.now())).toBeUndefined();
  });
});

describe('AbExperimentsService: update', () => {
  it('DRAFT: everything is editable; nothing is flagged before a first start', async () => {
    const h = buildAb();
    const draft = await h.createDraft();
    h.audit.record.mockClear();
    const next = await h.experiments.update(
      ADMIN,
      draft.id,
      {
        name: 'New name',
        notes: 'why',
        split_b: 30,
        css: '[data-section-key="product-tabs"]{display:none}',
        js: "ab.setText(ab.section('product-title')+' h1','Hi');",
        products: [
          { kind: 'product', id: IDS.mug },
          { kind: 'product', id: IDS.poster },
        ],
      },
      META,
    );
    expect(next).toMatchObject({
      name: 'New name',
      notes: 'why',
      split_b: 30,
      products_count: 2,
      code_changed_at: null,
      targets: [
        '[data-section-key="product-tabs"]',
        '[data-section-key="product-title"]',
      ],
      code_warnings: ['js_used'],
    });
    expect(h.actions()).toEqual([
      'ab_experiment.code_saved',
      'ab_experiment.updated',
    ]);
    expect(h.audit.record.mock.calls[1][0].fields).toEqual([
      'name',
      'notes',
      'split_b',
      'products',
    ]);
    expect(h.audit.record.mock.calls[0][0].targetLabel).toBe(
      `New name (${draft.id})`,
    );
    // A draft holds no slot.
    expect(h.db.abExperimentProduct.every((p) => !p.active)).toBe(true);
    // Editing a draft changes nothing on the storefront.
    expect(h.revalidation.revalidateStoreById).not.toHaveBeenCalled();
  });

  it('only the changed box is in the code_saved record; an unchanged save records nothing', async () => {
    const h = buildAb();
    const draft = await h.createDraft();
    h.audit.record.mockClear();
    await h.experiments.update(ADMIN, draft.id, { css: CSS, name: draft.name });
    expect(h.actions()).toEqual([]);
    await h.experiments.update(ADMIN, draft.id, { js: 'var a = 1;' });
    expect(h.actions()).toEqual(['ab_experiment.code_saved']);
    const fields = h.audit.record.mock.calls[0][0].fields as string[];
    expect(fields[0]).toBe('js');
    expect(fields.some((f) => f.startsWith('css'))).toBe(false);
    expect(fields).toContain('js_bytes:10');
  });

  it('RUNNING: name and notes only; code, split and products answer 409 AB_STATUS_FORBIDS_EDIT', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    const renamed = await h.experiments.update(ADMIN, running.id, {
      name: 'Renamed',
      notes: 'note',
    });
    expect(renamed).toMatchObject({ name: 'Renamed', notes: 'note' });
    const bodies = [
      ['css', { css: 'a{color:red}' }],
      ['js', { js: 'var a;' }],
      ['split_b', { split_b: 10 }],
      ['products', { products: [{ kind: 'product', id: IDS.poster }] }],
    ] as const;
    for (const [field, body] of bodies) {
      expect(
        await errorOf(h.experiments.update(ADMIN, running.id, body as never)),
      ).toMatchObject({
        http: 409,
        code: 'AB_STATUS_FORBIDS_EDIT',
        status: 'RUNNING',
        field,
      });
    }
    expect(h.db.abExperiment[0]).toMatchObject({ css: CSS, split_b: 50 });
    // The stored values sent back unchanged are not an edit.
    await expect(
      h.experiments.update(ADMIN, running.id, {
        css: CSS,
        split_b: 50,
        products: [{ kind: 'product', id: IDS.mug }],
      }),
    ).resolves.toMatchObject({ status: 'RUNNING' });
  });

  it('PAUSED: code, split and products are editable and the change is flagged', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    await h.experiments.pause(ADMIN, running.id);
    h.clock.now = new Date(h.clock.now.getTime() + DAY_MS);
    const edited = await h.experiments.update(ADMIN, running.id, {
      css: '[data-section-key="product-buy"]{--store-primary:#111}',
      products: [
        { kind: 'product', id: IDS.mug },
        { kind: 'product', id: IDS.poster },
      ],
    });
    expect(edited.code_changed_at).toEqual(h.clock.now);
    // New products take their slot at once (the experiment holds slots).
    expect(h.db.abExperimentProduct).toHaveLength(2);
    expect(h.db.abExperimentProduct.every((p) => p.active)).toBe(true);
    // A rename alone does not move the flag.
    const stamp = edited.code_changed_at;
    h.clock.now = new Date(h.clock.now.getTime() + DAY_MS);
    const renamed = await h.experiments.update(ADMIN, running.id, {
      name: 'Other',
    });
    expect(renamed.code_changed_at).toEqual(stamp);
  });

  it('PAUSED: products may not become empty, and a busy product is refused', async () => {
    const h = buildAb();
    const paused = await h.createRunning({ name: 'Paused one' });
    await h.experiments.pause(ADMIN, paused.id);
    expect(
      await codeOf(h.experiments.update(ADMIN, paused.id, { products: [] })),
    ).toBe('AB_NO_PRODUCTS');
    const other = await h.createRunning({
      name: 'Poster test',
      products: [{ kind: 'product', id: IDS.poster }],
    });
    expect(
      await errorOf(
        h.experiments.update(ADMIN, paused.id, {
          products: [
            { kind: 'product', id: IDS.mug },
            { kind: 'product', id: IDS.poster },
          ],
        }),
      ),
    ).toMatchObject({
      http: 409,
      code: 'AB_PRODUCT_BUSY',
      product_id: IDS.poster,
      experiment_id: other.id,
      experiment_name: 'Poster test',
    });
    expect(
      h.db.abExperimentProduct.filter((p) => p.experiment_id === paused.id),
    ).toHaveLength(1);
  });

  it('ENDED: nothing is editable', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    await h.experiments.end(ADMIN, running.id);
    for (const body of [{ name: 'x' }, { notes: 'x' }, { css: 'a{}' }]) {
      expect(await codeOf(h.experiments.update(ADMIN, running.id, body))).toBe(
        'AB_STATUS_FORBIDS_EDIT',
      );
    }
  });

  it('a status that moved between the read and the write refuses the edit', async () => {
    const h = buildAb();
    const draft = await h.createDraft();
    const updateMany = h.prisma.abExperiment.updateMany;
    h.prisma.abExperiment.updateMany = ((args: never) => {
      // Another request started the experiment meanwhile.
      h.db.abExperiment[0].status = 'RUNNING';
      return updateMany(args);
    }) as typeof updateMany;
    expect(
      await codeOf(h.experiments.update(ADMIN, draft.id, { css: 'a{c:d}' })),
    ).toBe('AB_STATUS_FORBIDS_EDIT');
    expect(h.db.abExperiment[0].css).toBe(CSS);
  });

  it('unknown id: 404 AB_EXPERIMENT_NOT_FOUND', async () => {
    const h = buildAb();
    for (const call of [
      h.experiments.adminGet(UNKNOWN_ID),
      h.experiments.update(ADMIN, UNKNOWN_ID, { name: 'x' }),
      h.experiments.start(ADMIN, UNKNOWN_ID),
      h.experiments.end(ADMIN, UNKNOWN_ID),
      h.experiments.remove(ADMIN, UNKNOWN_ID),
      h.experiments.regeneratePreviewToken(UNKNOWN_ID),
    ]) {
      expect(await errorOf(call)).toMatchObject({
        http: 404,
        code: 'AB_EXPERIMENT_NOT_FOUND',
      });
    }
  });
});

describe('AbExperimentsService: duplicate, delete, preview token, list', () => {
  it('duplicate: a new DRAFT with the same code, split and products, new secrets, no counters', async () => {
    const h = buildAb();
    const running = await h.createRunning({ split_b: 20, notes: 'n' });
    const copy = await h.experiments.duplicate(ADMIN, running.id, undefined);
    expect(copy).toMatchObject({
      name: 'Buy button colour (copy)',
      status: 'DRAFT',
      split_b: 20,
      css: CSS,
      products_count: 1,
      started_at: null,
      visitors: { A: 0, B: 0 },
    });
    expect(copy.id).not.toBe(running.id);
    expect(copy.preview_token).not.toBe(running.preview_token);
    const [a, b] = h.db.abExperiment;
    expect(a.visitor_salt).not.toBe(b.visitor_salt);
    expect(
      (await h.experiments.duplicate(ADMIN, running.id, ' Mine ')).name,
    ).toBe('Mine');
    const long = await h.createDraft({ name: 'x'.repeat(120), products: [] });
    expect(
      (await h.experiments.duplicate(ADMIN, long.id, undefined)).name,
    ).toHaveLength(120);
  });

  it('delete: a DRAFT only', async () => {
    const h = buildAb();
    const draft = await h.createDraft();
    h.audit.record.mockClear();
    await h.experiments.remove(ADMIN, draft.id, META);
    expect(h.db.abExperiment).toHaveLength(0);
    expect(h.db.abExperimentProduct).toHaveLength(0);
    expect(h.actions()).toEqual(['ab_experiment.deleted']);

    const running = await h.createRunning();
    expect(
      await errorOf(h.experiments.remove(ADMIN, running.id)),
    ).toMatchObject({
      http: 409,
      code: 'AB_INVALID_TRANSITION',
      from: 'RUNNING',
      action: 'delete',
    });
    expect(h.db.abExperiment).toHaveLength(1);
  });

  it('preview token: replaced on request, never for an ENDED experiment', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    const { preview_token } = await h.experiments.regeneratePreviewToken(
      running.id,
    );
    expect(preview_token).toMatch(/^[0-9a-f]{64}$/);
    expect(preview_token).not.toBe(running.preview_token);
    expect((await h.experiments.adminGet(running.id)).preview_token).toBe(
      preview_token,
    );
    await h.experiments.end(ADMIN, running.id);
    expect(await codeOf(h.experiments.regeneratePreviewToken(running.id))).toBe(
      'AB_INVALID_TRANSITION',
    );
  });

  it('preview token rotation and the code of a duplicate are audited, without token or code text', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    h.audit.record.mockClear();
    const { preview_token } = await h.experiments.regeneratePreviewToken(
      running.id,
      ADMIN,
      META,
    );
    expect(h.audit.record).toHaveBeenCalledTimes(1);
    expect(h.audit.record.mock.calls[0][0]).toMatchObject({
      action: 'ab_experiment.updated',
      fields: ['preview_token'],
    });
    expect(JSON.stringify(h.audit.record.mock.calls)).not.toContain(
      preview_token,
    );

    h.audit.record.mockClear();
    const copy = await h.experiments.duplicate(ADMIN, running.id, undefined);
    expect(h.actions()).toEqual([
      'ab_experiment.created',
      'ab_experiment.code_saved',
    ]);
    const fields = h.audit.record.mock.calls[1][0].fields as string[];
    expect(fields[0]).toBe('css');
    expect(fields.some((f) => /^css_sha256:[0-9a-f]{12}$/.test(f))).toBe(true);
    expect(fields).toContain(`css_bytes:${Buffer.byteLength(copy.css)}`);
    expect(JSON.stringify(h.audit.record.mock.calls)).not.toContain(copy.css);
  });

  it('start re-checks products and code inside its transaction (an edit that raced the read)', async () => {
    type Harness = ReturnType<typeof buildAb>;
    const cases: Array<[(h: Harness) => void, string]> = [
      [
        (h) => {
          h.db.abExperiment[0].css = '';
        },
        'AB_NO_CODE',
      ],
      [
        (h) => {
          h.db.abExperimentProduct = [];
        },
        'AB_NO_PRODUCTS',
      ],
    ];
    for (const [mutate, code] of cases) {
      const h = buildAb();
      const draft = await h.createDraft();
      const original = h.prisma.$transaction.bind(h.prisma) as <T>(
        fn: (tx: typeof h.prisma) => Promise<T>,
      ) => Promise<T>;
      jest
        .spyOn(h.prisma, '$transaction')
        .mockImplementationOnce(
          (fn: (tx: typeof h.prisma) => Promise<unknown>) => {
            // The concurrent PATCH commits after start() read the row.
            mutate(h);
            return original(fn);
          },
        );
      expect(await codeOf(h.experiments.start(ADMIN, draft.id, META))).toBe(
        code,
      );
      expect(h.db.abExperiment[0].status).toBe('DRAFT');
      expect(h.db.abExperimentProduct.every((p) => !p.active)).toBe(true);
    }
  });

  it('admin list: filters, search, paging, newest first, visitors per variant', async () => {
    const h = buildAb();
    setApp(h.db, IDS.storeB, { available: true, enabled: true });
    const a = await h.createRunning({ name: 'Alpha colour' });
    const b = await h.createDraft({
      name: 'Beta text',
      store_id: IDS.storeB,
      products: [],
    });
    h.db.abExperiment[0].created_at = new Date('2026-12-01T00:00:00Z');
    h.db.abExperiment[1].created_at = new Date('2026-12-02T00:00:00Z');
    const day = (d: string) => new Date(`${d}T00:00:00Z`);
    h.db.abExperimentDaily.push(
      {
        experiment_id: a.id,
        variant: 'A',
        day: day('2026-12-05'),
        visitors: 7,
      },
      {
        experiment_id: a.id,
        variant: 'B',
        day: day('2026-12-05'),
        visitors: 5,
      },
      {
        experiment_id: a.id,
        variant: 'B',
        day: day('2026-12-06'),
        visitors: 2,
      },
    );
    const all = await h.experiments.adminList({});
    expect(all).toMatchObject({ total: 2, page: 1, limit: 20 });
    expect(all.items.map((i) => i.id)).toEqual([b.id, a.id]);
    expect(all.items[1].visitors).toEqual({ A: 7, B: 7 });
    expect(all.items[0]).not.toHaveProperty('css');
    expect(all.items[0]).not.toHaveProperty('preview_token');
    expect(
      (await h.experiments.adminList({ store_id: IDS.storeB })).items,
    ).toHaveLength(1);
    expect(
      (await h.experiments.adminList({ status: 'RUNNING' })).items[0].id,
    ).toBe(a.id);
    expect(
      (await h.experiments.adminList({ search: 'BETA' })).items[0].id,
    ).toBe(b.id);
    const page2 = await h.experiments.adminList({ page: 2, limit: 1 });
    expect(page2.items.map((i) => i.id)).toEqual([a.id]);
  });
});

describe('AbExperimentsService: store helpers', () => {
  it('product picker: products of the store only, search, and who holds a busy product', async () => {
    const h = buildAb();
    const running = await h.createRunning({ name: 'Mug test' });
    const { items } = await h.experiments.productPicker(IDS.storeA, {});
    expect(items.map((i) => i.id).sort()).toEqual(
      [IDS.mug, IDS.poster, IDS.draftProduct].sort(),
    );
    expect(items.find((i) => i.id === IDS.mug)?.busy_experiment).toEqual({
      id: running.id,
      name: 'Mug test',
    });
    expect(items.find((i) => i.id === IDS.poster)?.busy_experiment).toBeNull();
    const found = await h.experiments.productPicker(IDS.storeA, {
      search: 'POSTER',
    });
    expect(found.items.map((i) => i.id)).toEqual([IDS.poster]);
    expect(await codeOf(h.experiments.productPicker(IDS.storeB, {}))).toBe(
      'STORE_APP_NOT_AVAILABLE',
    );
  });

  it('sections: the published product template, or has_template false', async () => {
    const h = buildAb();
    expect(await h.experiments.sections(IDS.storeA)).toEqual({
      has_template: false,
      published_at: null,
      sections: [],
    });
    const publishedAt = new Date('2026-11-20T08:00:00Z');
    h.db.page.push({
      id: 'page-1',
      store_id: IDS.storeA,
      type: 'PRODUCT_TEMPLATE',
      published_version_id: 'v1',
      published_version: {
        published_at: publishedAt,
        snapshot: {
          sections: [
            {
              id: 's-row',
              parent_id: null,
              section_key: 'layout-row',
              sort_order: 0,
              settings: {},
            },
            {
              id: 's-buy',
              parent_id: 's-row',
              section_key: 'product-buy',
              sort_order: 1,
            },
            { broken: true },
          ],
        },
      },
    });
    // A draft template of another store is not it.
    h.db.page.push({
      id: 'page-2',
      store_id: IDS.storeB,
      type: 'PRODUCT_TEMPLATE',
      published_version_id: null,
    });
    expect(await h.experiments.sections(IDS.storeA)).toEqual({
      has_template: true,
      published_at: publishedAt,
      sections: [
        {
          id: 's-row',
          section_key: 'layout-row',
          parent_id: null,
          sort_order: 0,
          is_hidden: false,
        },
        {
          id: 's-buy',
          section_key: 'product-buy',
          parent_id: 's-row',
          sort_order: 1,
          is_hidden: false,
        },
      ],
    });
    expect((await h.experiments.sections(IDS.storeB)).has_template).toBe(false);
  });

  it('settings: read with defaults, admin write is audited and refreshes the storefront', async () => {
    const h = buildAb();
    expect(await h.experiments.getSettings(IDS.storeB)).toEqual({
      store_id: IDS.storeB,
      store_name: 'Beta Store',
      store_slug: 'beta',
      store_public_host: null,
      app: { available: false, enabled: false },
      settings: { require_consent: false },
    });
    const saved = await h.experiments.putSettings(
      ADMIN,
      IDS.storeA,
      { require_consent: true },
      META,
    );
    expect(saved).toEqual({
      store_id: IDS.storeA,
      store_name: 'Alpha Store',
      store_slug: 'alpha',
      store_public_host: 'alpha.example.com',
      app: { available: true, enabled: true },
      settings: { require_consent: true },
    });
    expect(h.apps.updateSettings).toHaveBeenCalledWith(
      IDS.storeA,
      'ab_testing',
      { require_consent: true },
    );
    expect(h.apps.settingsChanged).toHaveBeenCalledWith(IDS.storeA);
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ab_testing.settings_updated',
        targetId: IDS.storeA,
        targetLabel: 'Alpha Store',
        fields: ['require_consent'],
      }),
    );
    // Not available: the store-apps service refuses, nothing is audited.
    h.audit.record.mockClear();
    await expect(
      h.experiments.putSettings(ADMIN, IDS.storeB, { require_consent: true }),
    ).rejects.toBeDefined();
    expect(h.audit.record).not.toHaveBeenCalled();
  });
});

// M181b: the owner of an INDEPENDENT store authors (ab-owner.service.spec.ts).
// The read-only view below is what the owner of a MARKETPLACE store keeps.
const asMarketplace = (h: ReturnType<typeof buildAb>) => {
  const store = h.db.store.find((s) => s.id === IDS.storeA);
  if (store) store.store_type = 'MARKETPLACE';
};

describe('AbExperimentsService: marketplace store owner (read-only + stop)', () => {
  it('lists what runs or ran in the own store, never a draft, never another store', async () => {
    const h = buildAb();
    asMarketplace(h);
    setApp(h.db, IDS.storeB, { available: true, enabled: true });
    const running = await h.createRunning({ name: 'Running' });
    await h.createDraft({ name: 'Draft', products: [] });
    await h.createDraft({
      name: 'Other store',
      store_id: IDS.storeB,
      products: [],
    });
    const list = await h.experiments.ownerList(IDS.ownerA, {});
    expect(list.items.map((i) => i.name)).toEqual(['Running']);
    expect(list.total).toBe(1);
    expect(list.items[0].id).toBe(running.id);
    expect(
      (await h.experiments.ownerList(IDS.ownerA, { status: 'ENDED' })).items,
    ).toEqual([]);
    // Asking for drafts does not reveal them.
    expect(
      await h.experiments.ownerList(IDS.ownerA, { status: 'DRAFT' }),
    ).toMatchObject({ items: [], total: 0 });
    expect((await h.experiments.ownerList(IDS.ownerB, {})).items).toEqual([]);
  });

  it('detail: the code is readable, the preview token is absent', async () => {
    const h = buildAb();
    asMarketplace(h);
    const running = await h.createRunning();
    const detail = await h.experiments.ownerGet(IDS.ownerA, running.id);
    expect(detail.css).toBe(CSS);
    expect(detail).not.toHaveProperty('preview_token');
    expect(JSON.stringify(detail)).not.toContain(running.preview_token);
  });

  it('a draft, an experiment of another store and an unknown id answer 404', async () => {
    const h = buildAb();
    asMarketplace(h);
    setApp(h.db, IDS.storeB, { available: true });
    const draft = await h.createDraft({ products: [] });
    const running = await h.createRunning();
    expect(await codeOf(h.experiments.ownerGet(IDS.ownerA, draft.id))).toBe(
      'AB_EXPERIMENT_NOT_FOUND',
    );
    expect(await codeOf(h.experiments.ownerGet(IDS.ownerA, UNKNOWN_ID))).toBe(
      'AB_EXPERIMENT_NOT_FOUND',
    );
    expect(await codeOf(h.experiments.ownerGet(IDS.ownerB, running.id))).toBe(
      'AB_EXPERIMENT_NOT_FOUND',
    );
    expect(
      await codeOf(
        h.experiments.ownerEnd({ ...OWNER_A, id: IDS.ownerB }, running.id),
      ),
    ).toBe('AB_EXPERIMENT_NOT_FOUND');
    expect(
      await codeOf(h.experiments.ownerExperimentId(IDS.ownerB, running.id)),
    ).toBe('AB_EXPERIMENT_NOT_FOUND');
    expect(h.db.abExperiment.find((e) => e.id === running.id)?.status).toBe(
      'RUNNING',
    );
  });

  it('every owner route answers 403 while the app is not available; works while it is off', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    setApp(h.db, IDS.storeA, { enabled: false });
    expect((await h.experiments.ownerList(IDS.ownerA, {})).items).toHaveLength(
      1,
    );
    setApp(h.db, IDS.storeA, { available: false });
    for (const call of [
      h.experiments.ownerList(IDS.ownerA, {}),
      h.experiments.ownerGet(IDS.ownerA, running.id),
      h.experiments.ownerExperimentId(IDS.ownerA, running.id),
      h.experiments.ownerEnd(OWNER_A, running.id),
    ]) {
      expect(await errorOf(call)).toMatchObject({
        http: 403,
        code: 'STORE_APP_NOT_AVAILABLE',
      });
    }
    expect(h.db.abExperiment[0].status).toBe('RUNNING');
  });

  it('Stop: ends a RUNNING or PAUSED experiment with the owner as actor', async () => {
    const h = buildAb();
    asMarketplace(h);
    const running = await h.createRunning();
    h.audit.record.mockClear();
    h.revalidation.revalidateStoreById.mockClear();
    const ended = await h.experiments.ownerEnd(OWNER_A, running.id, META);
    expect(ended).toMatchObject({ status: 'ENDED', ended_by_role: 'CREATOR' });
    expect(ended).not.toHaveProperty('preview_token');
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ab_experiment.ended',
        actor: OWNER_A,
        targetId: IDS.storeA,
      }),
    );
    expect(h.revalidation.revalidateStoreById).toHaveBeenCalledWith(IDS.storeA);
    expect(h.db.abExperimentProduct.every((p) => !p.active)).toBe(true);
    // Already ended: 409.
    expect(
      await errorOf(h.experiments.ownerEnd(OWNER_A, running.id)),
    ).toMatchObject({
      http: 409,
      code: 'AB_INVALID_TRANSITION',
      from: 'ENDED',
      action: 'end',
    });
  });
});
