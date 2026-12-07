import { ForbiddenException } from '@nestjs/common';
import type { ReauthService } from '../security/reauth.service';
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
import { AbOwnerService } from './ab-owner.service';
import type { AbActor } from './ab-testing.types';

jest.mock('../storefront/storefront.service', () => ({
  resolveProductTargetBySlug: jest.fn(),
}));

const OWNER_B: AbActor = {
  id: IDS.ownerB,
  email: 'owner-b@store.test',
  role: 'CREATOR',
};
const PASSWORD = 'correct horse';
const OK = { current_password: PASSWORD };
const JS = "ab.setText(ab.section('product-buy') + ' button', 'Buy now');";
const UNKNOWN_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

/** The real services plus the owner service over a ReauthService double. */
function build() {
  const h = buildAb();
  // Same answers as TwoFactorService.checkStepUp without 2FA.
  const verify = jest.fn(
    (
      _userId: string,
      input: { current_password?: string; totp_code?: string },
      _opts: { purpose: string; meta?: unknown },
    ) => {
      if (!input.current_password) {
        return Promise.reject(
          new ForbiddenException({
            code: 'REAUTH_REQUIRED',
            message: 'Confirm your password to continue',
          }),
        );
      }
      if (input.current_password !== PASSWORD) {
        return Promise.reject(
          new ForbiddenException({
            code: 'REAUTH_PASSWORD_INVALID',
            message: 'The password is not correct',
          }),
        );
      }
      return Promise.resolve({});
    },
  );
  const owner = new AbOwnerService(h.experiments, {
    verify,
  } as unknown as ReauthService);
  const ownerDraft = (
    over: Partial<Parameters<typeof owner.create>[1]> = {},
    actor: AbActor = OWNER_A,
  ) =>
    owner.create(
      actor,
      {
        name: 'Owner test',
        css: CSS,
        products: [{ kind: 'product', id: IDS.mug }],
        ...over,
      },
      META,
    );
  /** Audit records so far as [action, actor role, actor id]. */
  const trail = () =>
    h.audit.record.mock.calls.map((call) => {
      const input = call[0] as { action: string; actor: AbActor };
      return [input.action, input.actor.role, input.actor.id];
    });
  return { ...h, owner, verify, ownerDraft, trail };
}

describe('AbOwnerService: the owner of an INDEPENDENT store manages A/B testing alone', () => {
  it('full lifecycle without the admin: create, edit, preview link, start, pause, resume, end, results', async () => {
    const h = build();
    const draft = await h.ownerDraft();
    expect(draft).toMatchObject({
      store_id: IDS.storeA,
      status: 'DRAFT',
      css: CSS,
      split_b: 50,
      products_count: 1,
    });
    // The owner who authors gets the preview token (preview link).
    expect(draft.preview_token).toMatch(/^[0-9a-f]{64}$/);
    expect(h.db.abExperiment[0].created_by).toBe(IDS.ownerA);

    // A draft is listed and readable for this owner.
    const list = await h.experiments.ownerList(IDS.ownerA, {});
    expect(list.items.map((i) => [i.id, i.status])).toEqual([
      [draft.id, 'DRAFT'],
    ]);
    expect(
      (await h.experiments.ownerList(IDS.ownerA, { status: 'DRAFT' })).total,
    ).toBe(1);
    expect(
      (await h.experiments.ownerList(IDS.ownerA, { search: 'nothing' })).total,
    ).toBe(0);
    const read = await h.experiments.ownerGet(IDS.ownerA, draft.id);
    expect(read.preview_token).toBe(draft.preview_token);

    // Edit: name, products and split (no JS: no password asked).
    const edited = await h.owner.update(
      OWNER_A,
      draft.id,
      {
        name: 'Renamed',
        split_b: 30,
        products: [
          { kind: 'product', id: IDS.mug },
          { kind: 'product', id: IDS.poster },
        ],
      },
      META,
    );
    expect(edited).toMatchObject({
      name: 'Renamed',
      split_b: 30,
      products_count: 2,
    });
    expect(h.verify).not.toHaveBeenCalled();

    // Preview link: rotate.
    const rotated = await h.owner.regeneratePreviewToken(
      OWNER_A,
      draft.id,
      META,
    );
    expect(rotated.preview_token).toMatch(/^[0-9a-f]{64}$/);
    expect(rotated.preview_token).not.toBe(draft.preview_token);

    const started = await h.owner.start(OWNER_A, draft.id, OK, META);
    expect(started.status).toBe('RUNNING');
    expect(h.db.abExperimentProduct.every((p) => p.active)).toBe(true);
    const paused = await h.owner.pause(OWNER_A, draft.id, META);
    expect(paused.status).toBe('PAUSED');
    const resumed = await h.owner.resume(OWNER_A, draft.id, META);
    expect(resumed.status).toBe('RUNNING');

    h.clock.now = new Date(h.clock.now.getTime() + 2 * DAY_MS);
    const results = await h.results.results(
      await h.experiments.ownerExperimentId(IDS.ownerA, draft.id),
    );
    expect(results).toMatchObject({
      days_running: 2,
      enough_data: false,
      experiment: { id: draft.id, status: 'RUNNING' },
    });

    const ended = await h.experiments.ownerEnd(OWNER_A, draft.id, META);
    expect(ended).toMatchObject({ status: 'ENDED', ended_by_role: 'CREATOR' });
    expect(h.db.abExperimentProduct.every((p) => !p.active)).toBe(true);
    // The storefront was refreshed at every transition.
    expect(h.revalidation.revalidateStoreById).toHaveBeenCalledTimes(4);

    // Every audit line names the owner, never an admin.
    expect(h.trail()).toEqual(
      [
        'ab_experiment.created',
        'ab_experiment.code_saved',
        'ab_experiment.updated',
        'ab_experiment.updated',
        'ab_experiment.started',
        'ab_experiment.paused',
        'ab_experiment.resumed',
        'ab_experiment.ended',
      ].map((action) => [action, 'CREATOR', IDS.ownerA]),
    );
    expect(h.audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ab_experiment.started',
        actor: OWNER_A,
        targetType: 'store',
        targetId: IDS.storeA,
        targetLabel: `Renamed (${draft.id})`,
        meta: META,
      }),
    );
  });

  it('duplicate and delete a draft; an experiment the admin made is the owner own to manage', async () => {
    const h = build();
    const byAdmin = await h.createRunning({ name: 'By admin' });
    const copy = await h.owner.duplicate(OWNER_A, byAdmin.id, undefined, META);
    expect(copy).toMatchObject({
      name: 'By admin (copy)',
      status: 'DRAFT',
      css: CSS,
      products_count: 1,
    });
    expect(copy.preview_token).not.toBe(byAdmin.preview_token);
    expect(h.db.abExperiment.find((e) => e.id === copy.id)?.created_by).toBe(
      IDS.ownerA,
    );
    // Only a draft can be deleted.
    expect(
      await errorOf(h.owner.remove(OWNER_A, byAdmin.id, META)),
    ).toMatchObject({ http: 409, code: 'AB_INVALID_TRANSITION' });
    await h.owner.remove(OWNER_A, copy.id, META);
    expect(h.db.abExperiment.map((e) => String(e.id))).toEqual([byAdmin.id]);
    // The owner pauses what the admin started.
    expect((await h.owner.pause(OWNER_A, byAdmin.id, META)).status).toBe(
      'PAUSED',
    );
    expect(h.trail().slice(-4)).toEqual([
      ['ab_experiment.created', 'CREATOR', IDS.ownerA],
      ['ab_experiment.code_saved', 'CREATOR', IDS.ownerA],
      ['ab_experiment.deleted', 'CREATOR', IDS.ownerA],
      ['ab_experiment.paused', 'CREATOR', IDS.ownerA],
    ]);
  });

  it('the admin rules hold on the owner path: validation, size caps, status rules, one experiment per product', async () => {
    const h = build();
    expect(await codeOf(h.ownerDraft({ name: '   ' }))).toBe('AB_NAME_INVALID');
    expect(await codeOf(h.ownerDraft({ split_b: 100 }))).toBe(
      'AB_SPLIT_INVALID',
    );
    expect(
      await errorOf(h.ownerDraft({ css: 'é'.repeat(10001) })),
    ).toMatchObject({ http: 400, code: 'AB_CODE_TOO_LARGE', field: 'css' });
    expect(await codeOf(h.ownerDraft({ css: '@import url(x)' }))).toBe(
      'AB_CSS_FORBIDDEN',
    );
    expect(await codeOf(h.ownerDraft({ js: '</script>', ...OK }))).toBe(
      'AB_JS_FORBIDDEN',
    );
    expect(
      await codeOf(
        h.ownerDraft({
          products: [
            { kind: 'product', id: IDS.mug },
            { kind: 'product', id: IDS.mug },
          ],
        }),
      ),
    ).toBe('AB_PRODUCT_INVALID');
    expect(h.db.abExperiment).toHaveLength(0);

    // The displayed-price rule is reported as a code warning, as for admins.
    const priced = await h.ownerDraft({
      css: '[data-product-price]{color:red}',
      products: [],
    });
    expect(priced.code_warnings).toContain('price_reference');

    // Start needs a product and code.
    expect(await codeOf(h.owner.start(OWNER_A, priced.id, OK, META))).toBe(
      'AB_NO_PRODUCTS',
    );
    // RUNNING: code, split and products are locked.
    const running = await h.owner.start(
      OWNER_A,
      (await h.ownerDraft()).id,
      OK,
      META,
    );
    expect(
      await errorOf(h.owner.update(OWNER_A, running.id, { split_b: 10 }, META)),
    ).toMatchObject({
      http: 409,
      code: 'AB_STATUS_FORBIDS_EDIT',
      field: 'split_b',
    });
    // One running experiment per product.
    const second = await h.ownerDraft({ name: 'Second' });
    expect(
      await errorOf(h.owner.start(OWNER_A, second.id, OK, META)),
    ).toMatchObject({
      http: 409,
      code: 'AB_PRODUCT_BUSY',
      product_id: IDS.mug,
      experiment_id: running.id,
    });
    expect(
      await errorOf(h.owner.resume(OWNER_A, running.id, META)),
    ).toMatchObject({ http: 409, code: 'AB_INVALID_TRANSITION' });
  });

  it('picker, sections and settings of the own store; the consent setting is read-only', async () => {
    const h = build();
    setApp(h.db, IDS.storeA, { settings: { require_consent: true } });
    const picker = await h.owner.productPicker(OWNER_A, {});
    expect(picker.items.map((i) => i.id).sort()).toEqual(
      [IDS.mug, IDS.poster, IDS.draftProduct].sort(),
    );
    expect(await h.owner.sections(OWNER_A)).toMatchObject({
      has_template: false,
    });
    expect(await h.experiments.ownerSettings(IDS.ownerA)).toEqual({
      store_id: IDS.storeA,
      store_name: 'Alpha Store',
      store_slug: 'alpha',
      store_public_host: 'alpha.example.com',
      store_type: 'INDEPENDENT',
      can_manage: true,
      manage_blocked_reason: null,
      app: { available: true, enabled: true },
      settings: { require_consent: true },
    });
    // No owner method writes the setting.
    expect(Object.getOwnPropertyNames(AbOwnerService.prototype)).not.toContain(
      'putSettings',
    );
  });
});

describe('AbOwnerService: step-up for new JS and for start', () => {
  it('saving JS needs the password; CSS, name, split and products do not', async () => {
    const h = build();
    // Create with JS.
    expect(await errorOf(h.ownerDraft({ js: JS }))).toMatchObject({
      http: 403,
      code: 'REAUTH_REQUIRED',
    });
    expect(
      await codeOf(h.ownerDraft({ js: JS, current_password: 'wrong' })),
    ).toBe('REAUTH_PASSWORD_INVALID');
    expect(h.db.abExperiment).toHaveLength(0);
    const withJs = await h.ownerDraft({ js: JS, ...OK });
    expect(withJs.js).toBe(JS);
    expect(withJs.code_warnings).toContain('js_used');
    expect(h.verify).toHaveBeenLastCalledWith(
      IDS.ownerA,
      { current_password: PASSWORD, totp_code: undefined },
      { purpose: 'ab_experiment.code_saved', meta: META },
    );

    // Update: a CSS-only change and the same JS sent again ask nothing.
    h.verify.mockClear();
    await h.owner.update(
      OWNER_A,
      withJs.id,
      { css: `${CSS} `, js: JS, name: 'Other name' },
      META,
    );
    expect(h.verify).not.toHaveBeenCalled();
    // A JS change does, and nothing is saved without it.
    expect(
      await codeOf(
        h.owner.update(OWNER_A, withJs.id, { js: `${JS} // v2` }, META),
      ),
    ).toBe('REAUTH_REQUIRED');
    expect(h.db.abExperiment[0].js).toBe(JS);
    const saved = await h.owner.update(
      OWNER_A,
      withJs.id,
      { js: `${JS} // v2`, ...OK, totp_code: '123456' },
      META,
    );
    expect(saved.js).toBe(`${JS} // v2`);
    expect(h.verify).toHaveBeenLastCalledWith(
      IDS.ownerA,
      { current_password: PASSWORD, totp_code: '123456' },
      { purpose: 'ab_experiment.code_saved', meta: META },
    );
    // The password never reaches the stored row or the audit log.
    expect(JSON.stringify(h.db.abExperiment)).not.toContain(PASSWORD);
    expect(JSON.stringify(h.audit.record.mock.calls)).not.toContain(PASSWORD);
  });

  it('a form mistake is answered before the password is checked', async () => {
    const h = build();
    expect(
      await codeOf(h.ownerDraft({ js: JS, name: ' ', current_password: 'x' })),
    ).toBe('AB_NAME_INVALID');
    const running = await h.owner.start(
      OWNER_A,
      (await h.ownerDraft()).id,
      OK,
      META,
    );
    h.verify.mockClear();
    expect(
      await codeOf(h.owner.update(OWNER_A, running.id, { js: JS }, META)),
    ).toBe('AB_STATUS_FORBIDS_EDIT');
    expect(h.verify).not.toHaveBeenCalled();
  });

  it('start needs the password; pause, resume and end do not', async () => {
    const h = build();
    const draft = await h.ownerDraft();
    expect(
      await errorOf(h.owner.start(OWNER_A, draft.id, {}, META)),
    ).toMatchObject({
      http: 403,
      code: 'REAUTH_REQUIRED',
    });
    expect(h.db.abExperiment[0].status).toBe('DRAFT');
    expect(h.db.abExperimentProduct.some((p) => p.active)).toBe(false);
    await h.owner.start(OWNER_A, draft.id, OK, META);
    expect(h.verify).toHaveBeenLastCalledWith(
      IDS.ownerA,
      { current_password: PASSWORD, totp_code: undefined },
      { purpose: 'ab_experiment.started', meta: META },
    );
    h.verify.mockClear();
    await h.owner.pause(OWNER_A, draft.id, META);
    await h.owner.resume(OWNER_A, draft.id, META);
    await h.experiments.ownerEnd(OWNER_A, draft.id, META);
    expect(h.verify).not.toHaveBeenCalled();
  });

  it('the admin path asks for no step-up', async () => {
    const h = build();
    const exp = await h.createRunning({ js: JS });
    expect(exp.status).toBe('RUNNING');
    expect(h.verify).not.toHaveBeenCalled();
  });
});

describe('AbOwnerService: who may not', () => {
  it('the owner of a MARKETPLACE store gets 403 AB_OWNER_INDEPENDENT_ONLY on every authoring call, and keeps read + Stop', async () => {
    const h = build();
    setApp(h.db, IDS.storeB, { available: true, enabled: true });
    const running = await h.experiments.start(
      ADMIN,
      (
        await h.createDraft({
          store_id: IDS.storeB,
          products: [{ kind: 'custom_product', id: IDS.customTee }],
        })
      ).id,
      META,
    );
    const draft = await h.createDraft({ store_id: IDS.storeB, products: [] });
    h.audit.record.mockClear();
    const rows = JSON.stringify(h.db.abExperiment);
    for (const call of [
      h.ownerDraft({ products: [] }, OWNER_B),
      h.owner.update(OWNER_B, running.id, { name: 'Mine now' }, META),
      h.owner.start(OWNER_B, draft.id, OK, META),
      h.owner.pause(OWNER_B, running.id, META),
      h.owner.resume(OWNER_B, running.id, META),
      h.owner.duplicate(OWNER_B, running.id, undefined, META),
      h.owner.remove(OWNER_B, draft.id, META),
      h.owner.regeneratePreviewToken(OWNER_B, running.id, META),
      h.owner.productPicker(OWNER_B, {}),
      h.owner.sections(OWNER_B),
    ]) {
      expect(await errorOf(call)).toMatchObject({
        http: 403,
        code: 'AB_OWNER_INDEPENDENT_ONLY',
      });
    }
    expect(JSON.stringify(h.db.abExperiment)).toBe(rows);
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.verify).not.toHaveBeenCalled();

    // Today's behaviour is kept: read without drafts and tokens, and Stop.
    expect(await h.experiments.ownerSettings(IDS.ownerB)).toMatchObject({
      store_type: 'MARKETPLACE',
      can_manage: false,
      manage_blocked_reason: 'NOT_INDEPENDENT',
    });
    const list = await h.experiments.ownerList(IDS.ownerB, {});
    expect(list.items.map((i) => i.id)).toEqual([running.id]);
    expect(
      await h.experiments.ownerGet(IDS.ownerB, running.id),
    ).not.toHaveProperty('preview_token');
    expect(await codeOf(h.experiments.ownerGet(IDS.ownerB, draft.id))).toBe(
      'AB_EXPERIMENT_NOT_FOUND',
    );
    const ended = await h.experiments.ownerEnd(OWNER_B, running.id, META);
    expect(ended).toMatchObject({ status: 'ENDED', ended_by_role: 'CREATOR' });
    expect(ended).not.toHaveProperty('preview_token');
  });

  it('an owner cannot touch an experiment of another store: 404, nothing changes', async () => {
    const h = build();
    // A second independent store with its own running experiment.
    const storeB = h.db.store.find((s) => s.id === IDS.storeB);
    if (storeB) storeB.store_type = 'INDEPENDENT';
    setApp(h.db, IDS.storeB, { available: true, enabled: true });
    const other = await h.createRunning({
      store_id: IDS.storeB,
      products: [{ kind: 'product', id: IDS.otherStoreProduct }],
    });
    const otherDraft = await h.createDraft({
      store_id: IDS.storeB,
      products: [],
    });
    h.audit.record.mockClear();
    const rows = JSON.stringify(h.db.abExperiment);
    for (const call of [
      h.owner.update(OWNER_A, other.id, { name: 'Hijacked' }, META),
      h.owner.start(OWNER_A, otherDraft.id, OK, META),
      h.owner.pause(OWNER_A, other.id, META),
      h.owner.resume(OWNER_A, other.id, META),
      h.owner.duplicate(OWNER_A, other.id, undefined, META),
      h.owner.remove(OWNER_A, otherDraft.id, META),
      h.owner.regeneratePreviewToken(OWNER_A, other.id, META),
      h.experiments.ownerGet(IDS.ownerA, other.id),
      h.experiments.ownerExperimentId(IDS.ownerA, other.id),
      h.experiments.ownerEnd(OWNER_A, other.id, META),
      h.owner.pause(OWNER_A, UNKNOWN_ID, META),
    ]) {
      expect(await errorOf(call)).toMatchObject({
        http: 404,
        code: 'AB_EXPERIMENT_NOT_FOUND',
      });
    }
    expect(JSON.stringify(h.db.abExperiment)).toBe(rows);
    expect(h.audit.record).not.toHaveBeenCalled();
    expect((await h.experiments.ownerList(IDS.ownerA, {})).items).toEqual([]);
  });

  it('an owner cannot attach a product of another store, on create or on edit', async () => {
    const h = build();
    for (const products of [
      [{ kind: 'product' as const, id: IDS.otherStoreProduct }],
      [{ kind: 'custom_product' as const, id: IDS.customTee }],
      [{ kind: 'product' as const, id: UNKNOWN_ID }],
    ]) {
      expect(await errorOf(h.ownerDraft({ products }))).toMatchObject({
        http: 400,
        code: 'AB_PRODUCT_INVALID',
        product_id: products[0].id,
      });
    }
    expect(h.db.abExperiment).toHaveLength(0);
    const draft = await h.ownerDraft();
    expect(
      await codeOf(
        h.owner.update(
          OWNER_A,
          draft.id,
          {
            products: [
              { kind: 'product', id: IDS.mug },
              { kind: 'product', id: IDS.otherStoreProduct },
            ],
          },
          META,
        ),
      ),
    ).toBe('AB_PRODUCT_INVALID');
    expect(h.db.abExperimentProduct.map((p) => String(p.product_id))).toEqual([
      IDS.mug,
    ]);
  });

  it('a store id in the body cannot redirect a create to another store', async () => {
    const h = build();
    setApp(h.db, IDS.storeB, { available: true, enabled: true });
    const exp = await h.owner.create(
      OWNER_A,
      {
        name: 'Body store',
        products: [],
        store_id: IDS.storeB,
      } as unknown as Parameters<typeof h.owner.create>[1],
      META,
    );
    expect(exp.store_id).toBe(IDS.storeA);
  });

  it('app not available: every owner call is 403 STORE_APP_NOT_AVAILABLE (the admin emergency stop)', async () => {
    const h = build();
    const draft = await h.ownerDraft();
    const running = await h.owner.start(
      OWNER_A,
      (await h.ownerDraft({ products: [{ kind: 'product', id: IDS.poster }] }))
        .id,
      OK,
      META,
    );
    setApp(h.db, IDS.storeA, { available: false });
    const rows = JSON.stringify(h.db.abExperiment);
    for (const call of [
      h.ownerDraft({ name: 'New' }),
      h.owner.update(OWNER_A, draft.id, { name: 'X' }, META),
      h.owner.start(OWNER_A, draft.id, OK, META),
      h.owner.pause(OWNER_A, running.id, META),
      h.owner.resume(OWNER_A, running.id, META),
      h.owner.duplicate(OWNER_A, draft.id, undefined, META),
      h.owner.remove(OWNER_A, draft.id, META),
      h.owner.regeneratePreviewToken(OWNER_A, draft.id, META),
      h.owner.productPicker(OWNER_A, {}),
      h.owner.sections(OWNER_A),
      h.experiments.ownerSettings(IDS.ownerA),
      h.experiments.ownerList(IDS.ownerA, {}),
    ]) {
      expect(await errorOf(call)).toMatchObject({
        http: 403,
        code: 'STORE_APP_NOT_AVAILABLE',
      });
    }
    expect(JSON.stringify(h.db.abExperiment)).toBe(rows);
    // The admin still acts on the store's experiments.
    expect((await h.experiments.end(ADMIN, running.id, META)).status).toBe(
      'ENDED',
    );
  });

  it('app available but not enabled: authoring is 409 AB_APP_NOT_ENABLED; read, pause, delete and Stop still work', async () => {
    const h = build();
    const draft = await h.ownerDraft();
    const spare = await h.ownerDraft({ name: 'Spare', products: [] });
    const running = await h.owner.start(
      OWNER_A,
      (await h.ownerDraft({ products: [{ kind: 'product', id: IDS.poster }] }))
        .id,
      OK,
      META,
    );
    setApp(h.db, IDS.storeA, { enabled: false });
    const rows = JSON.stringify(h.db.abExperiment);
    for (const call of [
      h.ownerDraft({ name: 'New' }),
      h.owner.update(OWNER_A, draft.id, { name: 'X' }, META),
      h.owner.start(OWNER_A, draft.id, OK, META),
      h.owner.duplicate(OWNER_A, draft.id, undefined, META),
      h.owner.regeneratePreviewToken(OWNER_A, draft.id, META),
    ]) {
      expect(await errorOf(call)).toMatchObject({
        http: 409,
        code: 'AB_APP_NOT_ENABLED',
      });
    }
    expect(JSON.stringify(h.db.abExperiment)).toBe(rows);

    expect((await h.experiments.ownerList(IDS.ownerA, {})).total).toBe(3);
    expect(await h.experiments.ownerSettings(IDS.ownerA)).toMatchObject({
      can_manage: true,
      app: { available: true, enabled: false },
    });
    expect((await h.owner.pause(OWNER_A, running.id, META)).status).toBe(
      'PAUSED',
    );
    expect(await codeOf(h.owner.resume(OWNER_A, running.id, META))).toBe(
      'AB_APP_NOT_ENABLED',
    );
    await h.owner.remove(OWNER_A, spare.id, META);
    expect(
      (await h.experiments.ownerEnd(OWNER_A, running.id, META)).status,
    ).toBe('ENDED');
  });

  it('the admin path is unchanged: any store, no scope, the admin as actor', async () => {
    const h = build();
    const byOwner = await h.ownerDraft();
    h.audit.record.mockClear();
    // The admin edits, starts and ends what the owner made.
    await h.experiments.update(ADMIN, byOwner.id, { js: JS }, META);
    const started = await h.experiments.start(ADMIN, byOwner.id, META);
    expect(started.status).toBe('RUNNING');
    const ended = await h.experiments.end(ADMIN, byOwner.id, META);
    expect(ended).toMatchObject({ status: 'ENDED', ended_by_role: 'ADMIN' });
    expect(h.trail()).toEqual([
      ['ab_experiment.code_saved', 'ADMIN', IDS.admin],
      ['ab_experiment.started', 'ADMIN', IDS.admin],
      ['ab_experiment.ended', 'ADMIN', IDS.admin],
    ]);
    expect(h.verify).not.toHaveBeenCalled();
  });
});
