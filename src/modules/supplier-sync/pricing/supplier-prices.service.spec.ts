import type { DecidePendingDto, SaveRuleSetDto } from '../dto/prices.dto';
import {
  DEFAULT_RULE_SET,
  PENDING_STATUSES,
  RULE_HISTORY_LIMIT,
} from './pricing.constants';
import type { RuleSet } from './pricing.types';
import { ruleSetFingerprint } from './rule-set';
import {
  defaultRules,
  expectNoPrivateKeys,
  planOf,
  PRICE_CREATOR,
  PRICE_OTHER_STORE,
  PRICE_STORE,
  priceFailure,
  priceHarness,
  type PriceHarness,
} from './supplier-prices.fakes.mockspec';
import { daysSince } from './supplier-prices.views';

const TODAY = new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) =>
  new Date(Date.now() - n * 24 * 3600 * 1000).toISOString().slice(0, 10);

/** The body the rules form sends for the default set. */
const saveBody = (
  change: (set: RuleSet) => void = () => {},
): SaveRuleSetDto => {
  const set = defaultRules();
  change(set);
  return {
    base_currency: set.base_currency,
    rules: set.rules.map((r) => ({ ...r })),
    policy: { ...set.policy },
  } as SaveRuleSetDto;
};

describe('SupplierPricesService', () => {
  let h: PriceHarness;
  let conn: string;

  beforeEach(async () => {
    h = priceHarness();
    conn = await h.connect(PRICE_STORE);
  });

  const queueRun = () =>
    h.db.supplierSyncRun.create({
      data: {
        connection_id: conn,
        store_id: PRICE_STORE,
        kind: 'IMPORT',
        mode: 'DRY_RUN',
        status: 'QUEUED',
      },
    });
  const active = { status: 409, code: 'SUPPLIER_RUN_ACTIVE' };
  const codeOf = async (p: Promise<unknown>) => {
    const f = await priceFailure(p);
    return { status: f.status, code: f.body.code };
  };

  describe('rules', () => {
    it('answers the defaults before a connection or a set exists', async () => {
      const bare = await h.service.rules(PRICE_OTHER_STORE);
      expect(bare).toEqual({
        store_currency: 'SEK',
        applied: null,
        draft: null,
        defaults: DEFAULT_RULE_SET,
        band_steps: { SEK: '1', EUR: '0.05' },
        unfinished_version: null,
        pending_count: 0,
        history: [],
      });
      // No store of the rule sets was asked without a connection.
      expect(h.ruleSets.calls).toEqual([]);
      // The defaults are a copy: an edit of the answer changes no constant.
      bare.defaults.rules[0].fx_rate = '99';
      expect(DEFAULT_RULE_SET.rules[0].fx_rate).toBe('11.05');
      const empty = await h.service.rules(PRICE_STORE);
      expect(empty).toMatchObject({ applied: null, draft: null, history: [] });
    });

    it('answers the applied set, the draft, the history, rate ages and the counters', async () => {
      const old = h.ruleSets.seed(conn, { status: 'SUPERSEDED' });
      const dropped = h.ruleSets.seed(conn, { status: 'DISCARDED' });
      const rules = defaultRules();
      rules.rules[0].fx_set_at = daysAgo(120);
      rules.rules[1].fx_set_at = daysAgo(400);
      const applied = h.ruleSets.seed(conn, {
        status: 'APPLIED',
        rules,
        applied_at: new Date(),
        applied_run_id: 'run-7',
        frozen_at: new Date(),
        note: 'Autumn rate',
      });
      const fresh = defaultRules();
      fresh.rules[0].fx_set_at = daysAgo(3);
      const draft = h.ruleSets.seed(conn, { status: 'DRAFT', rules: fresh });
      h.ruleSets.unfinished = draft.version;
      h.pending.seed(conn, 'A-1');
      h.pending.seed(conn, 'A-2');
      h.pending.seed(conn, 'A-3', { status: 'REJECTED' });
      // Rows of another connection are never counted.
      h.pending.seed('conn-other', 'B-1');

      const answer = await h.service.rules(PRICE_STORE);
      expect(answer.applied).toMatchObject({
        version: applied.version,
        status: 'APPLIED',
        valid: true,
        frozen: true,
        note: 'Autumn rate',
        applied_run_id: 'run-7',
        created_by: 'user-1',
      });
      // The stored set, read through the lenient parser (canonical order).
      expect(answer.applied!.rules).toEqual({
        ...rules,
        rules: [rules.rules[1], rules.rules[0]],
      });
      // The SEK rate is older than the 90 days of the policy; the EUR rule
      // is the base currency, whose rate is 1 by definition: never stale.
      expect(answer.applied!.fx).toEqual([
        {
          currency: 'EUR',
          scope: 'GLOBAL',
          scope_ref: null,
          fx_set_at: daysAgo(400),
          age_days: 400,
          stale: false,
        },
        {
          currency: 'SEK',
          scope: 'GLOBAL',
          scope_ref: null,
          fx_set_at: daysAgo(120),
          age_days: 120,
          stale: true,
        },
      ]);
      expect(answer.draft).toMatchObject({
        version: draft.version,
        status: 'DRAFT',
        frozen: false,
        applied_at: null,
      });
      expect(answer.draft!.fx).toEqual([
        expect.objectContaining({
          currency: 'EUR',
          fx_set_at: null,
          age_days: null,
          stale: false,
        }),
        expect.objectContaining({
          currency: 'SEK',
          age_days: 3,
          stale: false,
        }),
      ]);
      expect(answer.unfinished_version).toBe(draft.version);
      expect(answer.pending_count).toBe(2);
      // Newest first, without the draft.
      expect(answer.history.map((v) => [v.version, v.status])).toEqual([
        [applied.version, 'APPLIED'],
        [dropped.version, 'DISCARDED'],
        [old.version, 'SUPERSEDED'],
      ]);
      // Every store call names the connection of the store in the JWT.
      expect(h.ruleSets.calls.every((c) => c.split(':')[1] === conn)).toBe(
        true,
      );
      expectNoPrivateKeys(answer);
    });

    it(`answers at most ${RULE_HISTORY_LIMIT} earlier versions`, async () => {
      for (let i = 0; i < RULE_HISTORY_LIMIT + 5; i++) {
        h.ruleSets.seed(conn, { status: 'SUPERSEDED' });
      }
      h.ruleSets.seed(conn, { status: 'DRAFT' });
      const answer = await h.service.rules(PRICE_STORE);
      expect(answer.history).toHaveLength(RULE_HISTORY_LIMIT);
      expect(answer.history[0].version).toBe(RULE_HISTORY_LIMIT + 5);
    });

    it('shows a stored set that no longer validates as invalid, without its rules', async () => {
      h.ruleSets.seed(conn, {
        status: 'APPLIED',
        rules: { v: 1, rules: 'broken' },
      });
      const answer = await h.service.rules(PRICE_STORE);
      expect(answer.applied).toMatchObject({
        valid: false,
        rules: null,
        fx: [],
      });
    });

    it('takes the currency of the store, else the platform default', async () => {
      h.db.stores.set(PRICE_STORE, {
        store_type: 'INDEPENDENT',
        creator_id: PRICE_CREATOR,
      } as never);
      expect((await h.service.rules(PRICE_STORE)).store_currency).toBe('EUR');
    });

    it('refuses a store that is not independent', async () => {
      h.db.stores.set('store-creator', { store_type: 'CREATOR' });
      expect(await codeOf(h.service.rules('store-creator'))).toEqual({
        status: 403,
        code: 'SUPPLIER_SYNC_INDEPENDENT_ONLY',
      });
    });
  });

  describe('saveDraft', () => {
    it('validates and saves the set as the draft, and prices nothing', async () => {
      const answer = await h.service.saveDraft('user-9', PRICE_STORE, {
        ...saveBody(),
        note: '  Winter\u0007 rate  ',
      } as SaveRuleSetDto);
      expect(answer.confirmed).toEqual([]);
      expect(answer.draft).toMatchObject({
        version: 1,
        status: 'DRAFT',
        valid: true,
        frozen: false,
        created_by: 'user-9',
        note: 'Winter  rate',
      });
      // The day a rate was set is stamped by the save; the rate of the base
      // currency is 1 by definition and gets no day.
      const saved = answer.draft.rules!;
      const byCurrency = Object.fromEntries(
        saved.rules.map((r) => [r.currency, r]),
      );
      expect(byCurrency.SEK).toMatchObject({
        multiplier: '2',
        fx_rate: '11.05',
        round_step: '1',
        round_mode: 'up',
        fx_set_at: TODAY,
      });
      expect(byCurrency.EUR).toMatchObject({
        multiplier: '2.5',
        fx_rate: '1',
        round_step: '0.05',
        fx_set_at: null,
      });
      expect(saved.policy).toEqual(DEFAULT_RULE_SET.policy);
      const row = h.ruleSets.rows[0];
      expect(row).toMatchObject({
        connection_id: conn,
        store_id: PRICE_STORE,
        status: 'DRAFT',
      });
      // The fingerprint is the one of the set that was stored.
      expect(row.fingerprint).toBe(ruleSetFingerprint(row.rules as RuleSet));
      expect(row.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      // No shop table was read or written, no run was queued.
      expect(h.shop.reads.map((r) => r.call)).toEqual([
        'platformConfig.findFirst',
      ]);
      expect(h.db.supplierSyncRun.rows).toHaveLength(0);
      expect(h.db.supplierModel.writes).toEqual([]);
      expectNoPrivateKeys(answer);
    });

    it('replaces an unfrozen draft in place, and starts a new version once a run froze it', async () => {
      await h.service.saveDraft('u', PRICE_STORE, saveBody());
      await h.service.saveDraft(
        'u',
        PRICE_STORE,
        saveBody((s) => {
          s.rules[0].fx_rate = '11.60';
        }),
      );
      expect(h.ruleSets.rows).toHaveLength(1);
      expect(
        (h.ruleSets.rows[0].rules as RuleSet).rules.find(
          (r) => r.currency === 'SEK',
        )!.fx_rate,
      ).toBe('11.6');
      h.ruleSets.rows[0].frozen_at = new Date();
      const next = await h.service.saveDraft('u', PRICE_STORE, saveBody());
      expect(next.draft.version).toBe(2);
      expect(h.ruleSets.rows.map((r) => r.status)).toEqual([
        'DISCARDED',
        'DRAFT',
      ]);
    });

    describe('the day of a rate', () => {
      const sekDay = async (body: SaveRuleSetDto) =>
        (
          await h.service.saveDraft('u', PRICE_STORE, body)
        ).draft.rules!.rules.find((r) => r.currency === 'SEK')!.fx_set_at;

      it('is kept from the applied set while the rate is the same number', async () => {
        const applied = defaultRules();
        applied.rules[0].fx_set_at = '2026-10-01';
        h.ruleSets.seed(conn, { status: 'APPLIED', rules: applied });
        expect(await sekDay(saveBody())).toBe('2026-10-01');
        // The same number, written with a trailing zero.
        expect(
          await sekDay(
            saveBody((s) => {
              s.rules[0].fx_rate = '11.050';
            }),
          ),
        ).toBe('2026-10-01');
      });

      it('is today when the rate changed', async () => {
        const applied = defaultRules();
        applied.rules[0].fx_set_at = '2026-10-01';
        h.ruleSets.seed(conn, { status: 'APPLIED', rules: applied });
        expect(
          await sekDay(
            saveBody((s) => {
              s.rules[0].fx_rate = '11.60';
            }),
          ),
        ).toBe(TODAY);
      });

      it('is kept from the draft when the applied set has another rate', async () => {
        const applied = defaultRules();
        applied.rules[0].fx_set_at = '2026-10-01';
        h.ruleSets.seed(conn, { status: 'APPLIED', rules: applied });
        const draft = defaultRules();
        draft.rules[0].fx_rate = '11.6';
        draft.rules[0].fx_set_at = '2026-11-20';
        h.ruleSets.seed(conn, { status: 'DRAFT', rules: draft });
        expect(
          await sekDay(
            saveBody((s) => {
              s.rules[0].fx_rate = '11.60';
            }),
          ),
        ).toBe('2026-11-20');
      });

      it('is the day the screen sent, and a day that does not exist is refused', async () => {
        expect(
          await sekDay(
            saveBody((s) => {
              s.rules[0].fx_set_at = '2026-09-15';
            }),
          ),
        ).toBe('2026-09-15');
        const refused = await priceFailure(
          h.service.saveDraft(
            'u',
            PRICE_STORE,
            saveBody((s) => {
              s.rules[0].fx_set_at = '2026-02-31';
            }),
          ),
        );
        expect(refused.body).toMatchObject({
          code: 'PRICE_RULES_INVALID',
          issues: [{ code: 'FX_SET_AT', path: 'rules.0.fx_set_at' }],
        });
      });
    });

    it('refuses an invalid set with a code and a path per field, never the value', async () => {
      const refused = await priceFailure(
        h.service.saveDraft(
          'u',
          PRICE_STORE,
          saveBody((s) => {
            s.rules[0].multiplier = '2,5-secret';
            s.rules[1].round_step = '0.07';
            s.policy.hold_pct = 0;
          }),
        ),
      );
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('PRICE_RULES_INVALID');
      const issues = refused.body.issues as { code: string; path: string }[];
      expect(issues).toEqual(
        expect.arrayContaining([
          { code: 'MULTIPLIER', path: 'rules.0.multiplier' },
          { code: 'ROUND_STEP_BAND', path: 'rules.1.round_step' },
          { code: 'HOLD_PCT', path: 'policy.hold_pct' },
        ]),
      );
      for (const issue of issues) {
        expect(Object.keys(issue).sort()).toEqual(['code', 'path']);
      }
      expect(JSON.stringify(refused.body)).not.toContain('secret');
      expect(h.ruleSets.rows).toHaveLength(0);
    });

    it("needs a rule for the store's own currency", async () => {
      const refused = await priceFailure(
        h.service.saveDraft(
          'u',
          PRICE_STORE,
          saveBody((s) => {
            s.rules = s.rules.filter((r) => r.currency === 'EUR');
          }),
        ),
      );
      expect(refused.body).toMatchObject({
        code: 'PRICE_RULES_INVALID',
        issues: [{ code: 'RULE_STORE_CURRENCY', path: 'rules' }],
      });
    });

    it('needs a confirmation for each warning, by its code', async () => {
      const below = saveBody((s) => {
        s.rules[0].multiplier = '0.9';
        s.rules[0].fx_rate = '17';
      });
      const refused = await priceFailure(
        h.service.saveDraft('u', PRICE_STORE, below),
      );
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({
        code: 'PRICE_RULES_CONFIRM_REQUIRED',
        warnings: ['BELOW_ONE', 'FX_RANGE'],
      });
      // One confirmation does not cover the other; an unknown word covers none.
      const half = await priceFailure(
        h.service.saveDraft('u', PRICE_STORE, {
          ...below,
          confirm: ['BELOW_ONE', 'EVERYTHING'],
        } as SaveRuleSetDto),
      );
      expect(half.body).toMatchObject({ warnings: ['FX_RANGE'] });
      expect(h.ruleSets.rows).toHaveLength(0);
      const saved = await h.service.saveDraft('u', PRICE_STORE, {
        ...below,
        confirm: ['FX_RANGE', 'BELOW_ONE'],
      } as SaveRuleSetDto);
      expect(saved.confirmed).toEqual(['BELOW_ONE', 'FX_RANGE']);
      expect(h.ruleSets.rows).toHaveLength(1);
    });

    it('asks before a factor that jumps against the applied set (a typing slip)', async () => {
      h.ruleSets.seed(conn, { status: 'APPLIED' });
      const slip = saveBody((s) => {
        s.rules[0].fx_rate = '15.5';
      });
      expect(
        (await priceFailure(h.service.saveDraft('u', PRICE_STORE, slip))).body,
      ).toMatchObject({
        code: 'PRICE_RULES_CONFIRM_REQUIRED',
        warnings: ['FACTOR_JUMP'],
      });
      // Without an applied set there is nothing to jump against.
      h.ruleSets.rows = [];
      await expect(
        h.service.saveDraft('u', PRICE_STORE, slip),
      ).resolves.toMatchObject({ confirmed: [] });
    });

    it('is refused while a run of the connection is queued or running', async () => {
      await queueRun();
      expect(
        await codeOf(h.service.saveDraft('u', PRICE_STORE, saveBody())),
      ).toEqual(active);
      expect(h.ruleSets.rows).toHaveLength(0);
    });

    it('needs a connection', async () => {
      expect(
        await codeOf(h.service.saveDraft('u', PRICE_OTHER_STORE, saveBody())),
      ).toEqual({ status: 409, code: 'SUPPLIER_NOT_VERIFIED' });
    });
  });

  describe('discardDraft', () => {
    it('drops the draft of the own connection only', async () => {
      const mine = h.ruleSets.seed(conn, { status: 'DRAFT' });
      const theirs = h.ruleSets.seed('conn-other', { status: 'DRAFT' });
      await expect(h.service.discardDraft(PRICE_STORE)).resolves.toEqual({
        discarded: true,
      });
      expect(mine.status).toBe('DISCARDED');
      expect(theirs.status).toBe('DRAFT');
      expect(await codeOf(h.service.discardDraft(PRICE_STORE))).toEqual({
        status: 404,
        code: 'PRICE_DRAFT_MISSING',
      });
    });

    it('is refused while a run is active: the run may reference the draft', async () => {
      const draft = h.ruleSets.seed(conn, { status: 'DRAFT' });
      await queueRun();
      expect(await codeOf(h.service.discardDraft(PRICE_STORE))).toEqual(active);
      expect(draft.status).toBe('DRAFT');
    });
  });

  describe('copy', () => {
    const missing = { status: 404, code: 'PRICE_RULE_SET_MISSING' };

    it('makes an earlier set the draft again, rules and rate days as they were', async () => {
      const rules = defaultRules();
      rules.rules[0].fx_rate = '10.4';
      rules.rules[0].fx_set_at = '2026-06-01';
      const old = h.ruleSets.seed(conn, {
        status: 'SUPERSEDED',
        rules,
        note: 'Summer',
      });
      h.ruleSets.seed(conn, { status: 'APPLIED' });
      const answer = await h.service.copy(
        'user-3',
        PRICE_STORE,
        String(old.version),
      );
      expect(answer.draft).toMatchObject({
        version: 3,
        status: 'DRAFT',
        created_by: 'user-3',
        note: 'Summer',
        frozen: false,
      });
      expect(
        answer.draft.rules!.rules.find((r) => r.currency === 'SEK'),
      ).toMatchObject({ fx_rate: '10.4', fx_set_at: '2026-06-01' });
      expect(answer.draft.rules!.policy).toEqual(rules.policy);
      // The source row is untouched.
      expect(old.status).toBe('SUPERSEDED');
      expect(old.rules).toEqual(rules);
    });

    it('does not ask again for a warning of a set that was saved before', async () => {
      const rules = defaultRules();
      rules.rules[0].multiplier = '0.9';
      const old = h.ruleSets.seed(conn, { status: 'SUPERSEDED', rules });
      const answer = await h.service.copy('u', PRICE_STORE, `${old.version}`);
      // The screen is told which warnings the set carries.
      expect(answer.confirmed).toEqual(['BELOW_ONE']);
    });

    it('answers 404 for a version that is not a version of the own connection', async () => {
      const foreign = h.ruleSets.seed('conn-other', {
        status: 'APPLIED',
        version: 4,
      });
      for (const version of [
        String(foreign.version),
        '7',
        '0',
        '-1',
        '1.5',
        '1e2',
        'abc',
        '',
        '99999999',
        '1000001',
      ]) {
        expect(await codeOf(h.service.copy('u', PRICE_STORE, version))).toEqual(
          missing,
        );
      }
      expect(h.ruleSets.rows).toHaveLength(1);
    });

    it('refuses a stored set that no longer validates', async () => {
      const broken = h.ruleSets.seed(conn, {
        status: 'SUPERSEDED',
        rules: { v: 1 },
      });
      const refused = await priceFailure(
        h.service.copy('u', PRICE_STORE, String(broken.version)),
      );
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({
        code: 'PRICE_RULES_INVALID',
        issues: [{ code: 'RULE_SET_SHAPE', path: 'rules' }],
      });
      // Valid then, not for the store as it is now (it sells in SEK).
      const rules = defaultRules();
      rules.rules = rules.rules.filter((r) => r.currency === 'EUR');
      const eurOnly = h.ruleSets.seed(conn, { status: 'SUPERSEDED', rules });
      expect(
        (
          await priceFailure(
            h.service.copy('u', PRICE_STORE, String(eurOnly.version)),
          )
        ).body,
      ).toMatchObject({
        code: 'PRICE_RULES_INVALID',
        issues: [{ code: 'RULE_STORE_CURRENCY', path: 'rules' }],
      });
    });

    it('is refused while a run is active', async () => {
      const old = h.ruleSets.seed(conn, { status: 'SUPERSEDED' });
      await queueRun();
      expect(
        await codeOf(h.service.copy('u', PRICE_STORE, String(old.version))),
      ).toEqual(active);
    });
  });

  describe('modelPrice', () => {
    let read: string;

    beforeEach(async () => {
      read = await h.addRun(conn);
      h.ruleSets.seed(conn, { status: 'APPLIED' });
      h.previewer.plan = planOf();
      h.shop.products.set('prod-1', {
        creator_id: PRICE_CREATOR,
        base_price: '66',
      });
      h.shop.variants.set('var-1', { product_id: 'prod-1', is_active: true });
      h.shop.variants.set('var-2', { product_id: 'prod-1', is_active: true });
      h.shop.variants.set('var-x', { product_id: 'prod-2', is_active: true });
    });

    it('answers sale prices and states of every variant, and nothing of the supplier side', async () => {
      const view = await h.service.modelPrice(PRICE_STORE, ' CA6554 ', {});
      expect(view).toEqual({
        code: 'CA6554',
        product_id: 'prod-1',
        version: 1,
        currency: 'SEK',
        action: 'PRICE',
        base_price_before: '66.00',
        base_price_after: '70.00',
        manual: false,
        zero_guard: false,
        variants: [
          {
            supplier_sku: 'CA6554-01-M',
            state: 'PRICED',
            change: 'up',
            old_amount: '66.00',
            new_amount: '70.00',
            change_pct: '6.06',
            active_before: true,
            active_after: true,
            alt: { EUR: '7.85' },
          },
          {
            supplier_sku: 'CA6554-01-4XL',
            state: 'UNPRICED',
            change: 'hidden',
            old_amount: '66.00',
            new_amount: null,
            change_pct: null,
            active_before: true,
            active_after: false,
            alt: {},
          },
          {
            supplier_sku: 'CA6554-01-5XL',
            state: 'HELD',
            change: 'unlinked',
            old_amount: null,
            new_amount: null,
            change_pct: null,
            active_before: null,
            active_after: null,
            alt: {},
          },
        ],
      });
      expectNoPrivateKeys(view);
    });

    it('asks the previewer under the own connection, creator, currency and read', async () => {
      await h.service.modelPrice(PRICE_STORE, 'CA6554', {});
      expect(h.previewer.requests).toHaveLength(1);
      expect(h.previewer.requests[0]).toMatchObject({
        connection_id: conn,
        store_id: PRICE_STORE,
        creator_id: PRICE_CREATOR,
        supplier_code: 'CA6554',
        rule_version: 1,
        store_currency: 'SEK',
        ledger_run_id: read,
        exclude_outlet: true,
      });
      expect(h.previewer.requests[0].rule_set.rules).toHaveLength(2);
    });

    it('is a read: two bounded shop reads, no write, no run', async () => {
      const runs = h.db.supplierSyncRun.rows.length;
      await h.service.modelPrice(PRICE_STORE, 'CA6554', {});
      expect(h.shop.reads).toEqual([
        {
          call: 'platformConfig.findFirst',
          args: { select: { default_currency: true } },
        },
        {
          call: 'product.findFirst',
          args: {
            where: { id: 'prod-1', creator_id: PRICE_CREATOR },
            select: { id: true, base_price: true },
          },
        },
        {
          call: 'productVariant.findMany',
          args: {
            where: { product_id: 'prod-1' },
            select: { id: true, is_active: true },
          },
        },
      ]);
      expect(h.db.supplierSyncRun.rows).toHaveLength(runs);
      expect(h.db.supplierModel.writes).toEqual([]);
      expect(h.ruleSets.rows.every((r) => r.frozen_at === null)).toBe(true);
    });

    it('takes the named version, else the draft, else the applied set', async () => {
      const draft = h.ruleSets.seed(conn, { status: 'DRAFT' });
      const old = h.ruleSets.seed(conn, { status: 'SUPERSEDED' });
      expect(
        (await h.service.modelPrice(PRICE_STORE, 'CA6554', {})).version,
      ).toBe(draft.version);
      expect(
        (
          await h.service.modelPrice(PRICE_STORE, 'CA6554', {
            version: old.version,
          })
        ).version,
      ).toBe(old.version);
      draft.status = 'DISCARDED';
      expect(
        (await h.service.modelPrice(PRICE_STORE, 'CA6554', {})).version,
      ).toBe(1);
      expect(
        await codeOf(
          h.service.modelPrice(PRICE_STORE, 'CA6554', { version: 77 }),
        ),
      ).toEqual({ status: 404, code: 'PRICE_RULE_SET_MISSING' });
      h.ruleSets.rows = [];
      expect(
        await codeOf(h.service.modelPrice(PRICE_STORE, 'CA6554', {})),
      ).toEqual({ status: 404, code: 'PRICE_RULE_SET_MISSING' });
    });

    it('keeps the stored price when the plan writes none, and marks a manual model', async () => {
      h.previewer.plan = planOf({
        action: 'MANUAL',
        base_price: null,
        base_price_changed: false,
        zero_guard: true,
      });
      expect(
        await h.service.modelPrice(PRICE_STORE, 'CA6554', {}),
      ).toMatchObject({
        action: 'MANUAL',
        manual: true,
        zero_guard: true,
        base_price_before: '66.00',
        base_price_after: '66.00',
      });
      h.previewer.plan = planOf({
        action: 'UNCHANGED',
        next_state: {
          v: 1,
          rule_version: 1,
          base_price: '70.00',
          manual: { at: '2026-12-01T00:00:00.000Z', run_id: 'run-1' },
          zero_guard: null,
        },
      });
      expect(
        (await h.service.modelPrice(PRICE_STORE, 'CA6554', {})).manual,
      ).toBe(true);
    });

    it("never reads a product of another store's creator, nor a model without a product", async () => {
      h.shop.products.set('prod-1', {
        creator_id: 'creator-b',
        base_price: '66',
      });
      const foreign = await h.service.modelPrice(PRICE_STORE, 'CA6554', {});
      expect(foreign.base_price_before).toBeNull();
      expect(foreign.base_price_after).toBe('70.00');
      expect(foreign.variants.map((v) => v.active_before)).toEqual([
        null,
        null,
        null,
      ]);
      expect(h.shop.reads.map((r) => r.call)).not.toContain(
        'productVariant.findMany',
      );
      h.shop.reads.length = 0;
      h.previewer.plan = planOf({ product_id: null, action: 'SKIP' });
      const unlinked = await h.service.modelPrice(PRICE_STORE, 'CA6554', {});
      expect(unlinked).toMatchObject({
        product_id: null,
        base_price_before: null,
      });
      expect(h.shop.reads.map((r) => r.call)).toEqual([
        'platformConfig.findFirst',
      ]);
    });

    it('answers 404 for a model the ledger does not hold or a code that is none', async () => {
      const notFound = { status: 404, code: 'SUPPLIER_MODEL_NOT_FOUND' };
      h.previewer.plan = null;
      expect(
        await codeOf(h.service.modelPrice(PRICE_STORE, 'ZZ0001', {})),
      ).toEqual(notFound);
      const asked = h.previewer.requests.length;
      for (const code of ['', '   ', 'A\u0000B', 'X'.repeat(65)]) {
        expect(
          await codeOf(h.service.modelPrice(PRICE_STORE, code, {})),
        ).toEqual(notFound);
      }
      // A code that is none never reaches the ledger.
      expect(h.previewer.requests).toHaveLength(asked);
    });

    it('needs a rule for the store currency and a qualified read of the ledger', async () => {
      const rules = defaultRules();
      rules.rules = rules.rules.filter((r) => r.currency === 'EUR');
      h.ruleSets.rows[0].rules = rules;
      expect(
        await codeOf(h.service.modelPrice(PRICE_STORE, 'CA6554', {})),
      ).toEqual({ status: 409, code: 'PRICE_STORE_CURRENCY' });
      h.ruleSets.rows[0].rules = defaultRules();
      h.db.supplierSyncRun.rows = [];
      expect(
        await codeOf(h.service.modelPrice(PRICE_STORE, 'CA6554', {})),
      ).toEqual({ status: 409, code: 'PRICE_LEDGER_NOT_QUALIFIED' });
      await h.addRun(conn, {
        stats: { calls: { total: 9 }, missing_sweep: 'done', read: {} },
      });
      expect(
        await codeOf(h.service.modelPrice(PRICE_STORE, 'CA6554', {})),
      ).toEqual({ status: 409, code: 'PRICE_LEDGER_NOT_QUALIFIED' });
      h.ruleSets.rows[0].rules = 'broken';
      expect(
        await codeOf(h.service.modelPrice(PRICE_STORE, 'CA6554', {})),
      ).toEqual({ status: 400, code: 'PRICE_RULES_INVALID' });
      expect(h.previewer.requests).toHaveLength(0);
    });

    it('needs a connection', async () => {
      expect(
        await codeOf(h.service.modelPrice(PRICE_OTHER_STORE, 'CA6554', {})),
      ).toEqual({ status: 409, code: 'SUPPLIER_NOT_VERIFIED' });
    });
  });

  describe('release', () => {
    const addModel = (data: Record<string, unknown>) =>
      h.db.supplierModel.create({
        data: {
          connection_id: conn,
          store_id: PRICE_STORE,
          supplier_code: 'CA6554',
          product_id: 'prod-1',
          ...data,
        },
      });
    const MARKED = {
      v: 1,
      rule_version: 3,
      base_price: '76.00',
      manual: { at: '2026-12-01T10:00:00.000Z', run_id: 'run-4' },
      zero_guard: {
        at: '2026-11-01T10:00:00.000Z',
        run_id: 'run-2',
        status_before: 'PUBLISHED',
      },
    };

    it('clears the manual mark so the next run writes the rule price, and writes no price itself', async () => {
      await addModel({ price_state: MARKED, price_action: 'MANUAL' });
      await expect(h.service.release(PRICE_STORE, 'CA6554')).resolves.toEqual({
        code: 'CA6554',
        released: true,
      });
      const row = h.db.supplierModel.rows[0];
      // The planner's released state: never priced, not manual; the zero
      // guard mark stays.
      expect(row.price_state).toEqual({
        v: 1,
        rule_version: null,
        base_price: null,
        manual: null,
        zero_guard: MARKED.zero_guard,
      });
      expect(row.price_action).toBeNull();
      // One write, of the two price columns of the app's own row.
      expect(h.db.supplierModel.writes.slice(1)).toEqual([
        {
          op: 'updateMany',
          data: { price_state: row.price_state, price_action: null },
        },
      ]);
      expect(h.shop.reads).toEqual([]);
      // Released once: it is not manual any more.
      expect(await codeOf(h.service.release(PRICE_STORE, 'CA6554'))).toEqual({
        status: 409,
        code: 'PRICE_MODEL_NOT_MANUAL',
      });
    });

    it('takes a model the last price run left as MANUAL, with or without a stored mark', async () => {
      await addModel({
        price_state: { ...MARKED, manual: null },
        price_action: 'MANUAL',
      });
      await h.service.release(PRICE_STORE, 'CA6554');
      expect(h.db.supplierModel.rows[0]).toMatchObject({
        price_action: null,
        price_state: { rule_version: null, manual: null },
      });
    });

    it('refuses a model that is not manual, and one of another store', async () => {
      await addModel({
        price_state: { ...MARKED, manual: null },
        price_action: 'UNCHANGED',
      });
      expect(await codeOf(h.service.release(PRICE_STORE, 'CA6554'))).toEqual({
        status: 409,
        code: 'PRICE_MODEL_NOT_MANUAL',
      });
      const notFound = { status: 404, code: 'SUPPLIER_MODEL_NOT_FOUND' };
      expect(await codeOf(h.service.release(PRICE_STORE, 'ZZ0001'))).toEqual(
        notFound,
      );
      // The same code under the other store's connection is not this model.
      const other = await h.connect(PRICE_OTHER_STORE);
      h.db.supplierModel.rows[0].price_action = 'MANUAL';
      expect(
        await codeOf(h.service.release(PRICE_OTHER_STORE, 'CA6554')),
      ).toEqual(notFound);
      expect(other).not.toBe(conn);
      expect(h.db.supplierModel.rows[0].price_action).toBe('MANUAL');
    });

    it('is refused while a run is active', async () => {
      await addModel({ price_state: MARKED, price_action: 'MANUAL' });
      await queueRun();
      expect(await codeOf(h.service.release(PRICE_STORE, 'CA6554'))).toEqual(
        active,
      );
      expect(h.db.supplierModel.rows[0].price_state).toEqual(MARKED);
    });
  });

  describe('pending', () => {
    beforeEach(() => {
      h.pending.seed(conn, 'A-1');
      h.pending.seed(conn, 'A-2');
      h.pending.seed(conn, 'A-3', { status: 'APPROVED' });
      h.pending.seed('conn-other', 'B-1');
    });

    it('lists the waiting changes of the own connection, newest first, sale prices only', async () => {
      const answer = await h.service.pending(PRICE_STORE, {});
      expect(answer).toMatchObject({ total: 2, page: 1, limit: 50 });
      expect(answer.items.map((i) => i.supplier_sku)).toEqual(['A-2', 'A-1']);
      expect(Object.keys(answer.items[0]).sort()).toEqual([
        'change_pct',
        'currency',
        'decided_at',
        'model_code',
        'new_amount',
        'old_amount',
        'run_id',
        'status',
        'supplier_sku',
        'updated_at',
      ]);
      expect(answer.by_status).toEqual({
        PENDING: 2,
        APPROVED: 1,
        REJECTED: 0,
        APPLIED: 0,
        SUPERSEDED: 0,
      });
      expect(Object.keys(answer.by_status)).toEqual([...PENDING_STATUSES]);
      expect(h.pending.lists).toEqual([
        { connection_id: conn, status: 'PENDING', page: 1, limit: 50 },
      ]);
      expectNoPrivateKeys(answer);
    });

    it('filters by status and pages inside the limits', async () => {
      const approved = await h.service.pending(PRICE_STORE, {
        status: 'APPROVED',
        page: 1,
        limit: 1,
      });
      expect(approved.items.map((i) => i.supplier_sku)).toEqual(['A-3']);
      const second = await h.service.pending(PRICE_STORE, {
        page: 2,
        limit: 1,
      });
      expect(second).toMatchObject({ total: 2, page: 2, limit: 1 });
      expect(second.items.map((i) => i.supplier_sku)).toEqual(['A-1']);
      // A limit above the maximum is cut, never passed on.
      const wide = await h.service.pending(PRICE_STORE, { limit: 5000 });
      expect(wide.limit).toBe(100);
      expect(h.pending.lists.at(-1)).toMatchObject({ limit: 100 });
    });

    it('refuses a status that is none, by the field and without the value', async () => {
      const refused = await priceFailure(
        h.service.pending(PRICE_STORE, { status: 'DROP TABLE' }),
      );
      expect(refused.status).toBe(400);
      expect(refused.body).toEqual({
        code: 'PRICE_PENDING_INVALID',
        message: 'Invalid pending request: status',
        field: 'status',
      });
    });

    it('is empty for a store without a connection', async () => {
      expect(await h.service.pending(PRICE_OTHER_STORE, {})).toEqual({
        items: [],
        total: 0,
        page: 1,
        limit: 50,
        by_status: {
          PENDING: 0,
          APPROVED: 0,
          REJECTED: 0,
          APPLIED: 0,
          SUPERSEDED: 0,
        },
      });
    });
  });

  describe('decide', () => {
    const decide = (store: string, body: object) =>
      h.service.decide('user-5', store, body as DecidePendingDto);
    const statusOf = (sku: string) =>
      h.pending.rows.find((r) => r.supplier_sku === sku)!.status;

    beforeEach(() => {
      h.pending.seed(conn, 'A-1');
      h.pending.seed(conn, 'A-2');
      h.pending.seed(conn, 'A-3');
      h.pending.seed('conn-other', 'A-1');
    });

    it('approves the named changes of the own connection, and writes no price', async () => {
      await expect(
        decide(PRICE_STORE, {
          skus: ['A-1', ' A-2 ', 'A-1'],
          decision: 'approve',
        }),
      ).resolves.toEqual({ changed: 2 });
      expect(h.pending.decisions).toEqual([
        {
          connection_id: conn,
          skus: ['A-1', 'A-2'],
          decision: 'approve',
          user_id: 'user-5',
        },
      ]);
      expect(statusOf('A-3')).toBe('PENDING');
      expect(h.shop.reads).toEqual([]);
      expect(h.db.supplierModel.writes).toEqual([]);
    });

    it("is scoped to the store: the same item code of another store's connection stays", async () => {
      const theirs = h.pending.rows.find(
        (r) => r.connection_id === 'conn-other',
      )!;
      await decide(PRICE_STORE, { skus: 'all', decision: 'reject' });
      expect(h.pending.decisions[0]).toMatchObject({
        connection_id: conn,
        skus: 'all',
        decision: 'reject',
      });
      expect(
        h.pending.rows
          .filter((r) => r.connection_id === conn)
          .map((r) => r.status),
      ).toEqual(['REJECTED', 'REJECTED', 'REJECTED']);
      expect(theirs).toMatchObject({ status: 'PENDING', decided_by: null });
      // A store without a connection decides nothing, not even with 'all'.
      expect(
        await codeOf(
          decide(PRICE_OTHER_STORE, { skus: 'all', decision: 'approve' }),
        ),
      ).toEqual({ status: 409, code: 'SUPPLIER_NOT_VERIFIED' });
      expect(theirs.status).toBe('PENDING');
      expect(h.pending.decisions).toHaveLength(1);
    });

    it('answers 404 when nothing waited under the named codes', async () => {
      expect(
        await codeOf(
          decide(PRICE_STORE, { skus: ['ZZ-9'], decision: 'approve' }),
        ),
      ).toEqual({ status: 404, code: 'PRICE_PENDING_NOT_FOUND' });
    });

    it('refuses a decision or a list that is none, before any row is touched', async () => {
      const invalid = { status: 400, code: 'PRICE_PENDING_INVALID' };
      for (const body of [
        { skus: 'all', decision: 'maybe' },
        { skus: 'all', decision: 'APPROVE' },
        { skus: 'everything', decision: 'approve' },
        { skus: [], decision: 'approve' },
        { skus: [''], decision: 'approve' },
        { skus: ['  '], decision: 'approve' },
        { skus: ['A\u0000'], decision: 'approve' },
        { skus: ['X'.repeat(65)], decision: 'approve' },
        { skus: [7], decision: 'approve' },
        { skus: null, decision: 'approve' },
      ]) {
        expect(await codeOf(decide(PRICE_STORE, body))).toEqual(invalid);
      }
      expect(h.pending.decisions).toEqual([]);
    });

    it('is refused while a run is active: the run plans from these rows', async () => {
      await queueRun();
      expect(
        await codeOf(decide(PRICE_STORE, { skus: 'all', decision: 'approve' })),
      ).toEqual(active);
      expect(h.pending.decisions).toEqual([]);
    });
  });

  describe('daysSince', () => {
    const now = new Date('2026-12-09T23:30:00.000Z');

    it('counts whole calendar days and refuses what is not a day', () => {
      expect(daysSince('2026-12-09', now)).toBe(0);
      expect(daysSince('2026-12-08', now)).toBe(1);
      expect(daysSince('2026-09-10', now)).toBe(90);
      // A day in the future is not a negative age.
      expect(daysSince('2026-12-25', now)).toBe(0);
      for (const bad of ['2026-02-31', '2026-13-01', '09/12/2026', '', 'x']) {
        expect(daysSince(bad, now)).toBeNull();
      }
      expect(daysSince(null, now)).toBeNull();
    });
  });
});
