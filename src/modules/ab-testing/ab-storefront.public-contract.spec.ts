import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { AuthGuard } from '@nestjs/passport';
import { UserRole } from '@prisma/client';
import { ROLES_KEY } from '../../common/decorators';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AbAdminController } from './ab-admin.controller';
import { AbOwnerController } from './ab-owner.controller';
import { AbStorefrontController } from './ab-storefront.controller';
import { IDS, setApp } from './ab-fake-db.mockspec';
import { ADMIN, CSS, buildAb, codeOf } from './ab-harness.mockspec';

jest.mock('../storefront/storefront.service', () => ({
  resolveProductTargetBySlug: jest.fn(),
}));

// The public experiment payload of a product page (contract section 4.1):
// its exact shape, every case that must answer null, and what may never be
// in it.

const PAYLOAD_KEYS = [
  'v',
  'id',
  'product_id',
  'split_b',
  'css',
  'js',
  'targets',
  'consent',
  'consent_pv',
];

describe('GET /storefront/:slug/products/:productSlug/experiment', () => {
  it('RUNNING experiment: exactly the contract payload', async () => {
    const h = buildAb();
    const running = await h.createRunning({
      split_b: 40,
      js: "ab.setText(ab.section('product-title')+' h1','Hi');",
      notes: 'internal note',
    });
    const payload = await h.experiments.storefrontPayload('alpha', 'mug');
    expect(payload).toEqual({
      v: 1,
      id: running.id,
      product_id: IDS.mug,
      split_b: 40,
      css: CSS,
      js: "ab.setText(ab.section('product-title')+' h1','Hi');",
      targets: [
        '[data-section-key="product-buy"]',
        '[data-section-key="product-title"]',
      ],
      consent: 'none',
      consent_pv: 0,
    });
    // Key order is part of the contract (the web embeds it as is).
    expect(Object.keys(payload ?? {})).toEqual(PAYLOAD_KEYS);
    // Any translated slug of the product resolves to the same answer.
    expect(await h.experiments.storefrontPayload('alpha', 'mug-sv')).toEqual(
      payload,
    );
  });

  it('never carries the name, notes, the preview token, the salt, a status or a counter', async () => {
    const h = buildAb();
    const running = await h.createRunning({
      name: 'Secret plan name',
      notes: 'internal note',
    });
    const row = h.db.abExperiment[0];
    const json = JSON.stringify(
      await h.experiments.storefrontPayload('alpha', 'mug'),
    );
    for (const secret of [
      'Secret plan name',
      'internal note',
      running.preview_token as string,
      row.visitor_salt as string,
      'RUNNING',
      'Alpha Store',
      ADMIN.id,
      'visitors',
    ]) {
      expect(json).not.toContain(secret);
    }
  });

  it('is identical for every call (one cache entry per product)', async () => {
    const h = buildAb();
    await h.createRunning();
    const a = JSON.stringify(
      await h.experiments.storefrontPayload('alpha', 'mug'),
    );
    const b = JSON.stringify(
      await h.experiments.storefrontPayload('alpha', 'mug'),
    );
    expect(a).toBe(b);
  });

  it('the consent setting travels in the payload', async () => {
    const h = buildAb();
    await h.createRunning();
    setApp(h.db, IDS.storeA, { settings: { require_consent: true } });
    expect(await h.experiments.storefrontPayload('alpha', 'mug')).toMatchObject(
      { consent: 'analytics', consent_pv: 0 },
    );
  });

  it('null for a product without a RUNNING experiment, and for an unknown product', async () => {
    const h = buildAb();
    await h.createRunning();
    expect(await h.experiments.storefrontPayload('alpha', 'poster')).toBeNull();
    expect(await h.experiments.storefrontPayload('alpha', 'nope')).toBeNull();
    // A draft product is not public: no experiment for it either.
    expect(await h.experiments.storefrontPayload('alpha', 'draft')).toBeNull();
  });

  it('null for DRAFT, PAUSED and ENDED experiments', async () => {
    const h = buildAb();
    const draft = await h.createDraft();
    expect(await h.experiments.storefrontPayload('alpha', 'mug')).toBeNull();
    await h.experiments.start(ADMIN, draft.id);
    expect(
      await h.experiments.storefrontPayload('alpha', 'mug'),
    ).not.toBeNull();
    await h.experiments.pause(ADMIN, draft.id);
    expect(await h.experiments.storefrontPayload('alpha', 'mug')).toBeNull();
    await h.experiments.resume(ADMIN, draft.id);
    expect(
      await h.experiments.storefrontPayload('alpha', 'mug'),
    ).not.toBeNull();
    await h.experiments.end(ADMIN, draft.id);
    expect(await h.experiments.storefrontPayload('alpha', 'mug')).toBeNull();
  });

  it('null while the app is off, withdrawn or its state is unreadable (fails closed)', async () => {
    const h = buildAb();
    await h.createRunning();
    setApp(h.db, IDS.storeA, { enabled: false });
    expect(await h.experiments.storefrontPayload('alpha', 'mug')).toBeNull();
    // Emergency stop of a store: the admin withdraws the availability.
    setApp(h.db, IDS.storeA, { available: false, enabled: true });
    expect(await h.experiments.storefrontPayload('alpha', 'mug')).toBeNull();
    setApp(h.db, IDS.storeA, { available: true, enabled: true });
    h.apps.unreadable = true;
    expect(await h.experiments.storefrontPayload('alpha', 'mug')).toBeNull();
    h.apps.unreadable = false;
    expect(
      await h.experiments.storefrontPayload('alpha', 'mug'),
    ).not.toBeNull();
  });

  it("null for another store's product slug; a store that is not open answers null", async () => {
    const h = buildAb();
    await h.createRunning();
    setApp(h.db, IDS.storeB, { available: true, enabled: true });
    // Store B has no product "mug" and no experiment.
    expect(await h.experiments.storefrontPayload('beta', 'mug')).toBeNull();
    expect(await h.experiments.storefrontPayload('beta', 'other')).toBeNull();
    h.db.store[0].is_active = false;
    expect(await h.experiments.storefrontPayload('alpha', 'mug')).toBeNull();
  });

  it('unknown store slug: 404 STORE_NOT_FOUND (like the sibling routes)', async () => {
    const h = buildAb();
    expect(await codeOf(h.experiments.storefrontPayload('nope', 'mug'))).toBe(
      'STORE_NOT_FOUND',
    );
  });

  it('a custom product of a marketplace store is found by its own id', async () => {
    const h = buildAb();
    setApp(h.db, IDS.storeB, { available: true, enabled: true });
    const running = await h.createRunning({
      store_id: IDS.storeB,
      products: [{ kind: 'custom_product', id: IDS.customTee }],
    });
    expect(
      await h.experiments.storefrontPayload('beta', 'custom-tee'),
    ).toMatchObject({ id: running.id, product_id: IDS.customTee });
  });
});

describe('preview by private token', () => {
  it('a DRAFT answers with preview: true (last key), also while the app is only available', async () => {
    const h = buildAb();
    const draft = await h.createDraft({ split_b: 10 });
    setApp(h.db, IDS.storeA, { enabled: false });
    const payload = await h.experiments.storefrontPayload(
      'alpha',
      'mug',
      draft.preview_token,
    );
    expect(payload).toEqual({
      v: 1,
      id: draft.id,
      product_id: IDS.mug,
      // Still the stored split: the head script forces B itself.
      split_b: 10,
      css: CSS,
      js: '',
      targets: ['[data-section-key="product-buy"]'],
      consent: 'none',
      consent_pv: 0,
      preview: true,
    });
    expect(Object.keys(payload ?? {})).toEqual([...PAYLOAD_KEYS, 'preview']);
  });

  it('RUNNING and PAUSED preview too; ENDED does not', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    const token = running.preview_token as string;
    expect(
      await h.experiments.storefrontPayload('alpha', 'mug', token),
    ).toMatchObject({ preview: true });
    await h.experiments.pause(ADMIN, running.id);
    expect(
      await h.experiments.storefrontPayload('alpha', 'mug', token),
    ).toMatchObject({ preview: true });
    await h.experiments.end(ADMIN, running.id);
    expect(
      await h.experiments.storefrontPayload('alpha', 'mug', token),
    ).toBeNull();
  });

  it('null for a wrong, malformed, empty or replaced token: never the normal answer', async () => {
    const h = buildAb();
    const running = await h.createRunning();
    const token = running.preview_token as string;
    const wrong = `${token.slice(0, 63)}${token.endsWith('0') ? '1' : '0'}`;
    for (const bad of [wrong, 'abc', '', 'x'.repeat(64), token.toUpperCase()]) {
      expect(
        await h.experiments.storefrontPayload('alpha', 'mug', bad),
      ).toBeNull();
    }
    await h.experiments.regeneratePreviewToken(running.id);
    expect(
      await h.experiments.storefrontPayload('alpha', 'mug', token),
    ).toBeNull();
  });

  it('null for a product the experiment does not list, another store, or a withdrawn app', async () => {
    const h = buildAb();
    const draft = await h.createDraft();
    const token = draft.preview_token as string;
    expect(
      await h.experiments.storefrontPayload('alpha', 'poster', token),
    ).toBeNull();
    expect(
      await h.experiments.storefrontPayload('beta', 'mug', token),
    ).toBeNull();
    setApp(h.db, IDS.storeA, { available: false });
    expect(
      await h.experiments.storefrontPayload('alpha', 'mug', token),
    ).toBeNull();
  });
});

// Route tables and guards: the public routes are open, authoring is the
// platform admin's, the owner has reads and one Stop action.

type Handler = (...args: unknown[]) => unknown;

function routesOf(controller: { prototype: object }): Map<string, Handler> {
  const base = Reflect.getMetadata(PATH_METADATA, controller) as string;
  const out = new Map<string, Handler>();
  const proto = controller.prototype as Record<string, Handler>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const handler = proto[name];
    if (name === 'constructor' || typeof handler !== 'function') continue;
    const path = Reflect.getMetadata(PATH_METADATA, handler) as
      | string
      | undefined;
    if (path === undefined) continue;
    const method =
      RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as number];
    out.set(`${method} /${base}${path === '/' ? '' : `/${path}`}`, handler);
  }
  return out;
}

const guardsOf = (target: object): unknown[] =>
  (Reflect.getMetadata(GUARDS_METADATA, target) as unknown[] | undefined) ?? [];

describe('A/B experiment route tables', () => {
  it('storefront: two public routes, no guard; the beacon answers 204', () => {
    const routes = routesOf(AbStorefrontController);
    expect([...routes.keys()].sort()).toEqual([
      'GET /storefront/:slug/products/:productSlug/experiment',
      'POST /storefront/:slug/ab/events',
    ]);
    expect(guardsOf(AbStorefrontController)).toEqual([]);
    for (const handler of routes.values())
      expect(guardsOf(handler)).toEqual([]);
    expect(
      Reflect.getMetadata(
        HTTP_CODE_METADATA,
        routes.get('POST /storefront/:slug/ab/events') as Handler,
      ),
    ).toBe(204);
  });

  it('admin: every route behind JWT + ADMIN', () => {
    expect(guardsOf(AbAdminController)).toEqual([AuthGuard('jwt'), RolesGuard]);
    expect(Reflect.getMetadata(ROLES_KEY, AbAdminController)).toEqual([
      UserRole.ADMIN,
    ]);
    expect([...routesOf(AbAdminController).keys()].sort()).toEqual(
      [
        'GET /admin/ab-testing/experiments',
        'POST /admin/ab-testing/experiments',
        'GET /admin/ab-testing/experiments/:id',
        'PATCH /admin/ab-testing/experiments/:id',
        'DELETE /admin/ab-testing/experiments/:id',
        'GET /admin/ab-testing/experiments/:id/results',
        'POST /admin/ab-testing/experiments/:id/start',
        'POST /admin/ab-testing/experiments/:id/pause',
        'POST /admin/ab-testing/experiments/:id/resume',
        'POST /admin/ab-testing/experiments/:id/end',
        'POST /admin/ab-testing/experiments/:id/duplicate',
        'POST /admin/ab-testing/experiments/:id/preview-token',
        'GET /admin/ab-testing/stores/:storeId/products',
        'GET /admin/ab-testing/stores/:storeId/sections',
        'GET /admin/ab-testing/stores/:storeId/settings',
        'PUT /admin/ab-testing/stores/:storeId/settings',
      ].sort(),
    );
  });

  it('owner: JWT + CREATOR; authoring routes since M181b, no settings write', () => {
    expect(guardsOf(AbOwnerController)).toEqual([AuthGuard('jwt'), RolesGuard]);
    expect(Reflect.getMetadata(ROLES_KEY, AbOwnerController)).toEqual([
      UserRole.CREATOR,
    ]);
    const routes = [...routesOf(AbOwnerController).keys()].sort();
    expect(routes).toEqual(
      [
        'GET /stores/my/ab-testing/settings',
        'GET /stores/my/ab-testing/products',
        'GET /stores/my/ab-testing/sections',
        'GET /stores/my/ab-testing/experiments',
        'POST /stores/my/ab-testing/experiments',
        'GET /stores/my/ab-testing/experiments/:id',
        'PATCH /stores/my/ab-testing/experiments/:id',
        'DELETE /stores/my/ab-testing/experiments/:id',
        'GET /stores/my/ab-testing/experiments/:id/results',
        'POST /stores/my/ab-testing/experiments/:id/start',
        'POST /stores/my/ab-testing/experiments/:id/pause',
        'POST /stores/my/ab-testing/experiments/:id/resume',
        'POST /stores/my/ab-testing/experiments/:id/end',
        'POST /stores/my/ab-testing/experiments/:id/duplicate',
        'POST /stores/my/ab-testing/experiments/:id/preview-token',
      ].sort(),
    );
    // The consent setting stays the admin's: the owner only reads it.
    expect(routes.some((r) => /^(PUT|PATCH|POST) .*settings/.test(r))).toBe(
      false,
    );
    // No owner route takes a store id: the store is the session's.
    expect(routes.some((r) => r.includes(':storeId'))).toBe(false);
  });
});
